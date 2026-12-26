/**
 * Coin tab → Trade group: real-wallet trading with semi-automatic exits.
 *
 *  Wallet     connect an injected browser wallet (EVM via EIP-6963 / window.ethereum, Solana via Wallet Standard /
 *             Phantom). The key never enters TradeMax; the desktop app has no wallet extensions → "Open in browser".
 *  Trade      quote → safety guard (deep scan verdict + buy/sell test) → limits → the user signs in the wallet.
 *  Auto rules arming switch (off by default), limits, default exit rules, positions, pending "Approve sell" prompts.
 *  Trade log  every real transaction with its explorer link, amounts, fees; CSV export.
 *
 * Rule engine: every page of the app (the open tab, the desktop app and the server's 24/7 alert engine) polls the
 * prices of open positions and evaluates their rules. A trigger is never executed automatically: the tab shows a
 * prominent "Approve sell" prompt that opens the wallet; every page also notifies through the app's outbox
 * (Telegram / WhatsApp / email — while the server engine runs, only it sends, so nothing is doubled).
 * Listens for 'trademax:coin-trade' {chainId, address, side?} to open the Trade window on a token.
 */
import { deepScan, dexTokenPairs, dexTokens } from '../coin/api';
import { chainOf, isEvmAddress, isSolanaAddress } from '../coin/chains';
import * as HW from '../coin/hotWallet';
import { clearHotKey, coinKey, getHotKey, hasSecretVault, loadCoinKeys, setHotKey } from '../coin/keys';
import { liqOf, type TokenPair } from '../coin/parsers';
import { safetyScore } from '../coin/scoring';
import { sellTest, type SellReport } from '../coin/sellTest';
import * as S from '../coin/swap';
import * as R from '../coin/tradeRules';
import * as W from '../coin/wallet';
import { notifyOut } from '../notify/outbox';

// ── State ───────────────────────────────────────────────────────────────────

const RT = (): W.Runtime => W.runtime(globalThis);
let st: R.TradeState = R.loadState();
const save = () => {
  if (RT() !== 'worker') R.saveState(st);
  render();
};
const reload = () => {
  const fresh = R.loadState();
  // Highs the engine saw since the last save survive a reload (the worker never saves).
  for (const p of fresh.positions) {
    const o = st.positions.find((x) => x.id === p.id);
    if (o) {
      p.highUsd = Math.max(p.highUsd, o.highUsd);
      p.highLiqUsd = Math.max(p.highLiqUsd, o.highLiqUsd);
    }
  }
  st = fresh;
  render();
};

interface Sess {
  evm?: { w: W.EvmWallet; address: string; chainId: number };
  sol?: { w: W.SolWallet; address: string };
}
const sess: Sess = {};
let evmList: W.EvmWallet[] = [];
let solList: W.SolWallet[] = [];
let scanned = false;
const lastSnap = new Map<string, R.Snap>();
let engineMsg = '';
let busy = '';

const views = new Set<() => void>();
/** EVM networks with a real-trading route, e.g. 'Ethereum · BNB Chain · Base · …'. */
const EVM_LABELS = () => Object.values(S.TRADE_CHAINS).filter((c) => c.kind === 'evm').map((c) => c.label).join(' · ');

function render(): void {
  for (const v of views) {
    try {
      v();
    } catch (e) {
      console.warn('coin trade view', e);
    }
  }
  renderPrompt();
}

// ── Formatting ──────────────────────────────────────────────────────────────

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
const usd = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const amt = (v: number) => (!Number.isFinite(v) ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: v >= 1000 ? 0 : v >= 1 ? 4 : 8 }));
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const time = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const errText = (e: unknown) => {
  const x = e as { code?: number; message?: string };
  if (x?.code === 4001) return 'You declined in the wallet';
  return (x?.message ?? String(e)).slice(0, 240);
};
const chainLabel = (id: string) => S.tradeChain(id)?.label ?? chainOf(id).label;

// ── Desktop / web ───────────────────────────────────────────────────────────

function desktopNotice(): string {
  return `<div class="ct-warn"><b>Open in browser to sign.</b> Wallet extensions (MetaMask, Rabby, Phantom …) live in a browser, not in the desktop app.
    ${st.webUrl ? `Your web version: <a href="#" data-ct-open-web>${esc(st.webUrl)}</a>.` : 'Enter your TradeMax web address in Wallet to open it from here.'}
    Rules keep being watched and notified here and by the web server's 24/7 alert engine. (WalletConnect for the desktop app may come later.)</div>`;
}
function openWeb(): void {
  const d = (globalThis as { trademaxDesktop?: { openExternal?(u: string): Promise<boolean> } }).trademaxDesktop;
  if (!st.webUrl) return void alert('Enter your TradeMax web address in Coin → Wallet first.');
  if (d?.openExternal) void d.openExternal(st.webUrl);
  else window.open(st.webUrl, '_blank', 'noopener');
}

// ── Secret guard ────────────────────────────────────────────────────────────

/** Any input inside `root` that receives a private key / seed phrase is cleared and warned about. */
function guardInputs(root: HTMLElement): void {
  root.addEventListener(
    'input',
    (e) => {
      const el = e.target as HTMLInputElement | HTMLTextAreaElement;
      if (!el || !('value' in el)) return;
      const what = W.detectSecret(el.value);
      if (!what) return;
      el.value = '';
      alert(`⚠ ${W.SECRET_WARNING}\n\n(It looked like ${what}.)`);
    },
    true,
  );
}

// ── Wallet ──────────────────────────────────────────────────────────────────

async function scanWallets(): Promise<void> {
  [evmList, solList] = await Promise.all([W.discoverEvm(), W.discoverSol()]);
  scanned = true;
  render();
}

async function connectEvm(w: W.EvmWallet): Promise<void> {
  const r = await W.evmConnect(w);
  sess.evm = { w, ...r };
  w.provider.on?.('accountsChanged', (a: unknown) => {
    const list = a as string[];
    if (sess.evm?.w === w) {
      if (list?.[0]) sess.evm.address = list[0];
      else sess.evm = undefined;
      render();
    }
  });
  w.provider.on?.('chainChanged', (c: unknown) => {
    if (sess.evm?.w === w) sess.evm.chainId = Number.parseInt(String(c), 16);
    render();
  });
  render();
}
async function connectSol(w: W.SolWallet): Promise<void> {
  const r = await W.solConnect(w);
  sess.sol = { w, ...r };
  render();
}

/** The connected wallet for a chain, connecting the first discovered one when none is. */
async function walletFor(chainId: string): Promise<{ kind: 'evm' | 'sol'; address: string }> {
  const c = S.tradeChain(chainId);
  if (!c) throw new Error(`No trading route on ${chainOf(chainId).label}`);
  if (!scanned) await scanWallets();
  if (c.kind === 'evm') {
    if (!sess.evm) {
      if (!evmList[0]) throw new Error('No EVM wallet extension found in this browser (MetaMask, Rabby, Coinbase Wallet …)');
      await connectEvm(evmList[0]);
    }
    await W.evmEnsureChain(sess.evm!.w, c.evm!);
    sess.evm!.chainId = c.evm!;
    return { kind: 'evm', address: sess.evm!.address };
  }
  if (!sess.sol) {
    if (!solList[0]) throw new Error('No Solana wallet extension found in this browser (Phantom, Solflare, Backpack …)');
    await connectSol(solList[0]);
  }
  return { kind: 'sol', address: sess.sol!.address };
}

function buildWallet(body: HTMLElement): () => void {
  body.innerHTML = '<div class="ct-root"></div>';
  const root = body.firstElementChild as HTMLElement;
  guardInputs(root);
  const bal: Record<string, string> = {};
  const draw = () => {
    const rt = RT();
    const evm = sess.evm;
    const sol = sess.sol;
    root.innerHTML = `
      <div class="ct-card ct-safe-note">🔒 <b>Your key never enters TradeMax.</b> Every transaction opens in your wallet and is signed by you. TradeMax never asks for a seed phrase or private key — if anything does, it is a scam.</div>
      ${rt === 'desktop' ? desktopNotice() : ''}
      ${rt === 'worker' ? '<div class="ct-warn">Server alert engine page: no wallet here, it only watches rules and notifies.</div>' : ''}
      <div class="ct-card"><div class="ct-h">EVM <small>${esc(EVM_LABELS())}</small></div>
        ${evm ? `<div class="ct-row"><span class="ct-ok">● ${esc(evm.w.name)}</span><code title="${esc(evm.address)}">${esc(short(evm.address))}</code><span class="ct-mut" title="Network the wallet is on">${esc(Object.values(S.TRADE_CHAINS).find((c) => c.evm === evm.chainId)?.label ?? `chain ${evm.chainId}`)}</span><span title="Native balance on the selected network (public RPC)">${esc(bal.evm ?? '')}</span>
          <select data-ct-switch title="Ask the wallet to switch network">${Object.values(S.TRADE_CHAINS).filter((c) => c.kind === 'evm').map((c) => `<option value="${c.evm}" ${c.evm === evm.chainId ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select>
          <button class="ct-mini" data-ct-forget="evm" title="Forget the session here (disconnect fully in the wallet's own settings)">Forget</button></div>` : ''}
        <div class="ct-row">${evmList.map((w, i) => `<button class="ct-mini" data-ct-cevm="${i}">${w.icon ? `<img src="${esc(w.icon)}" alt="" width="14" height="14">` : ''}Connect ${esc(w.name)}</button>`).join('') || `<span class="ct-mut">${scanned ? 'No EVM wallet extension found.' : ''}</span>`}</div></div>
      <div class="ct-card"><div class="ct-h">Solana</div>
        ${sol ? `<div class="ct-row"><span class="ct-ok">● ${esc(sol.w.name)}</span><code title="${esc(sol.address)}">${esc(short(sol.address))}</code><span title="SOL balance (public RPC)">${esc(bal.sol ?? '')}</span><button class="ct-mini" data-ct-forget="sol">Disconnect</button></div>` : ''}
        <div class="ct-row">${solList.map((w, i) => `<button class="ct-mini" data-ct-csol="${i}">${w.icon ? `<img src="${esc(w.icon)}" alt="" width="14" height="14">` : ''}Connect ${esc(w.name)}</button>`).join('') || `<span class="ct-mut">${scanned ? 'No Solana wallet extension found.' : ''}</span>`}</div></div>
      <div class="ct-row"><button class="ct-go" data-ct-scan ${rt !== 'web' ? 'disabled' : ''}>${scanned ? 'Re-scan wallets' : 'Find wallets'}</button><span class="ct-mut ct-msg"></span></div>
      <div class="ct-card"><label class="ct-lab" title="Used by the desktop app's 'Open in browser to sign'">TradeMax web address <input data-ct-weburl placeholder="https://trademax.example.com/" value="${esc(st.webUrl)}"></label></div>`;
  };
  const refreshBal = async () => {
    try {
      if (sess.evm) {
        const c = Object.values(S.TRADE_CHAINS).find((x) => x.evm === sess.evm!.chainId);
        if (c) bal.evm = `${amt(S.fromUnits(await S.nativeBalance(c.id, sess.evm.address), 18))} ${c.native}`;
      }
      if (sess.sol) bal.sol = `${amt(S.fromUnits(await S.nativeBalance('solana', sess.sol.address), 9))} SOL`;
    } catch {
      /* balance is cosmetic */
    }
    draw();
  };
  const msg = (t: string) => {
    const m = root.querySelector('.ct-msg');
    if (m) m.textContent = t;
  };
  root.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button,a');
    if (!t) return;
    if (t.hasAttribute('data-ct-open-web')) return (e.preventDefault(), openWeb());
    const run = (f: () => Promise<void>) => void f().then(refreshBal, (er) => msg(errText(er)));
    if (t.hasAttribute('data-ct-scan')) return run(scanWallets);
    if (t.dataset.ctCevm) return run(() => connectEvm(evmList[Number(t.dataset.ctCevm)]));
    if (t.dataset.ctCsol) return run(() => connectSol(solList[Number(t.dataset.ctCsol)]));
    if (t.dataset.ctForget === 'evm') sess.evm = undefined;
    if (t.dataset.ctForget === 'sol' && sess.sol) void W.solDisconnect(sess.sol.w).finally(() => ((sess.sol = undefined), render()));
    render();
  });
  root.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (t.hasAttribute('data-ct-switch') && sess.evm) void W.evmEnsureChain(sess.evm.w, Number(t.value)).then(() => ((sess.evm!.chainId = Number(t.value)), refreshBal()), (er) => msg(errText(er)));
    if (t.hasAttribute('data-ct-weburl')) {
      const v = t.value.trim();
      st.webUrl = /^https?:\/\//.test(v) || !v ? v : `https://${v}`;
      save();
    }
  });
  draw();
  if (RT() === 'web' && !scanned) void scanWallets();
  else void refreshBal();
  views.add(draw);
  return () => views.delete(draw);
}

// ── Trade execution (shared by Trade window and Approve sell) ───────────────

const scanCache = new Map<string, { at: number; verdict: R.GuardInput['verdict']; sec?: { isHoneypot?: boolean; cannotSell?: boolean; buyTax?: number; sellTax?: number }; pair: TokenPair }>();
const testCache = new Map<string, SellReport>();

async function bestPair(chainId: string, address: string): Promise<TokenPair> {
  const pairs = (await dexTokenPairs(chainId, address)).filter((p) => p.address.toLowerCase() === address.toLowerCase());
  pairs.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  if (!pairs[0]) throw new Error('No DEX pair found for this token');
  return pairs[0];
}

async function scanOf(chainId: string, address: string) {
  const k = `${chainId}:${address.toLowerCase()}`;
  const c = scanCache.get(k);
  if (c && Date.now() - c.at < 5 * 60_000) return c;
  await loadCoinKeys();
  const pair = await bestPair(chainId, address);
  const scan = await deepScan(pair, { dextoolsKey: coinKey('dextoolsKey') || undefined, birdeyeKey: coinKey('birdeyeKey') || undefined, bitqueryKey: coinKey('bitqueryKey') || undefined });
  const verdict = safetyScore({ pair, sec: scan.security, code: scan.code, evm: !!chainOf(chainId).evm }).verdict;
  const out = { at: Date.now(), verdict, sec: scan.security, pair };
  scanCache.set(k, out);
  return out;
}

async function testOf(chainId: string, address: string, fresh = false): Promise<SellReport> {
  const k = `${chainId}:${address.toLowerCase()}`;
  const c = testCache.get(k);
  if (c && !fresh && Date.now() - c.at < 10 * 60_000) return c;
  const r = await sellTest(chainId, address);
  testCache.set(k, r);
  return r;
}

interface Prepared {
  side: 'buy' | 'sell';
  chainId: string;
  address: string;
  symbol: string;
  decimals: number;
  q: S.Quote;
  usd: number;
  nativeUsd: number;
  priceUsd: number;
  liquidityUsd: number;
  pairAddress: string;
  guard: string[];
  /** Raw guard input (buys only), fed to R.mayAutoExecute so the hot-wallet path goes through guardBuy too. */
  guardInput?: R.GuardInput;
  limits: string[];
  taxPct?: number;
  owner?: string;
}

/** Quote + guard + limits for a trade. Buy amount in USD; sell amount in smallest token units. */
async function prepare(o: { side: 'buy' | 'sell'; chainId: string; address: string; usd?: number; amountRaw?: bigint; slippagePct: number; owner?: string }): Promise<Prepared> {
  const c = S.tradeChain(o.chainId);
  if (!c) throw new Error(`No trading route on ${chainOf(o.chainId).label} (supported: ${Object.values(S.TRADE_CHAINS).map((x) => x.label).join(', ')})`);
  const valid = c.kind === 'sol' ? isSolanaAddress(o.address) : isEvmAddress(o.address);
  if (!valid) throw new Error('Not a token address for this chain');
  const [sc, nUsd, decimals] = await Promise.all([scanOf(o.chainId, o.address), S.nativeUsd(o.chainId), S.tokenDecimals(o.chainId, o.address)]);
  let report: SellReport | undefined;
  if (o.side === 'buy') report = await testOf(o.chainId, o.address).catch(() => undefined);
  const tax = o.side === 'buy' ? sc.sec?.buyTax ?? report?.buyTax : sc.sec?.sellTax ?? testCache.get(`${o.chainId}:${o.address.toLowerCase()}`)?.sellTax;
  let amountIn: bigint;
  if (o.side === 'buy') {
    if (!(o.usd && o.usd > 0)) throw new Error('Enter an amount in USD');
    amountIn = S.toUnits((o.usd / nUsd).toFixed(c.decimals), c.decimals);
  } else {
    amountIn = o.amountRaw ?? 0n;
    if (amountIn <= 0n) throw new Error('Nothing to sell (balance 0)');
  }
  const q = c.kind === 'sol' ? await S.quoteSol(o.side, o.address, amountIn, o.slippagePct, tax ?? 0) : await S.quoteEvm(o.chainId, o.side, o.address, amountIn, o.slippagePct, tax ?? 0);
  const usdVal = o.side === 'buy' ? S.fromUnits(amountIn, c.decimals) * nUsd : S.fromUnits(q.amountOut, c.decimals) * nUsd;
  const guardInput: R.GuardInput | undefined = o.side === 'buy' ? { verdict: sc.verdict, isHoneypot: sc.sec?.isHoneypot, cannotSell: sc.sec?.cannotSell, sellTest: report?.verdict, sellTestAvailable: true } : undefined;
  const guard = guardInput ? R.guardBuy(guardInput) : [];
  const limits = R.checkLimits({ side: o.side, chainId: o.chainId, usd: usdVal, slippagePct: o.slippagePct, impactPct: q.impactPct, taxPct: tax }, st);
  return { side: o.side, chainId: o.chainId, address: o.address, symbol: sc.pair.symbol, decimals, q, usd: usdVal, nativeUsd: nUsd, priceUsd: sc.pair.priceUsd, liquidityUsd: sc.pair.liquidityUsd, pairAddress: sc.pair.pairAddress, guard, guardInput, limits, taxPct: tax, owner: o.owner };
}

/** What a trade belongs to: the position and rule keys a sell is for, and the journal's reason. */
interface TradeCtx {
  reason: string;
  rule?: string;
  posId?: string;
  keys?: string[];
}
/** Transactions this page is waiting for right now (the engine's re-check leaves them alone). */
const waiting = new Set<string>();

/**
 * Sends, logs and settles a trade. The log row and the "settling" record are saved as soon as the hash is known — for
 * the hot wallet that is before the broadcast, so a lost RPC answer or a page reload can never lose a sent
 * transaction. Positions and the journal change only once the chain confirms it (finalise / recheckSettling).
 */
async function settleTrade(p: Prepared, q: S.Quote, entry: R.LogEntry, ctx: TradeCtx, onStep: (t: string) => void, send: () => Promise<string>, knownTx?: string): Promise<{ entry: R.LogEntry; settled?: S.Settled }> {
  let sendErr: unknown;
  const tx = knownTx ?? (await send());
  entry.tx = tx;
  entry.at = Date.now();
  st.log.unshift(entry);
  st.settling.push({ tx, at: entry.at, chainId: p.chainId, side: p.side, address: p.address, symbol: p.symbol, pairAddress: p.pairAddress, decimals: p.decimals, owner: entry.wallet, qtyRaw: (p.side === 'buy' ? q.amountOut : q.amountIn).toString(), usd: p.usd, nativeUsd: p.nativeUsd, liquidityUsd: p.liquidityUsd, taxPct: p.taxPct, slippagePct: q.slippagePct, reason: ctx.reason, posId: ctx.posId, keys: ctx.keys });
  waiting.add(tx);
  try {
    save();
    if (knownTx)
      try {
        await send();
      } catch (e) {
        sendErr = e; // it may still have reached the network: look for it before calling it failed
      }
    onStep('Sent — waiting for confirmation…');
    const settled = await S.waitSettled(p.chainId, tx, { token: p.address, owner: entry.wallet }, sendErr ? 45_000 : undefined);
    if (!settled && sendErr && S.refusedByNode(sendErr)) {
      finalise(tx, { ok: false, fee: 0n });
      throw sendErr;
    }
    return { entry: finalise(tx, settled) ?? entry, settled };
  } finally {
    waiting.delete(tx);
  }
}

/** Applies a transaction's outcome once: log row, position, journal. `undefined` = still unknown (kept for re-checks). */
function finalise(tx: string, settled: S.Settled | undefined): R.LogEntry | undefined {
  const row = st.log.find((l) => l.tx === tx);
  const rec = st.settling.find((x) => x.tx === tx);
  if (!settled) {
    if (row) row.status = 'unknown';
    save();
    return row;
  }
  st.settling = st.settling.filter((x) => x.tx !== tx);
  if (row) row.status = settled.ok ? 'confirmed' : 'failed';
  if (row && rec) {
    const c = S.tradeChain(rec.chainId)!;
    row.feeText = `${amt(S.fromUnits(settled.fee, c.decimals))} ${c.native}`;
    row.feeUsd = S.fromUnits(settled.fee, c.decimals) * rec.nativeUsd;
    if (settled.ok && rec.side === 'buy' && settled.tokenDelta) row.outText = `${amt(S.fromUnits(settled.tokenDelta, rec.decimals))} ${rec.symbol}`;
    if (settled.ok && rec.side === 'sell' && settled.nativeOut) {
      row.outText = `${amt(S.fromUnits(settled.nativeOut, c.decimals))} ${c.native}`;
      row.usd = S.fromUnits(settled.nativeOut, c.decimals) * rec.nativeUsd;
    }
    if (settled.ok) {
      const qty = settled.tokenDelta ?? BigInt(rec.qtyRaw || '0');
      const pos = rec.side === 'buy' ? openPosition(rec, qty) : st.positions.find((x) => x.id === rec.posId);
      emitDone(rec, row, qty, pos);
      if (rec.side === 'sell') applySell(rec.posId, qty, rec.keys ?? []);
    } else rearm(rec);
  }
  save();
  return row;
}

/** A sell that did not happen: its rule may fire again. */
function rearm(rec: R.Settling): void {
  if (rec.side === 'sell' && rec.posId && rec.keys?.length) firedMem.delete(R.pendingId(rec.posId, rec.keys));
}

/** Looks again at transactions nobody is waiting for any more (slow network, page reloaded meanwhile). */
async function recheckSettling(now = Date.now()): Promise<void> {
  if (RT() === 'worker') return;
  for (const rec of [...st.settling]) {
    if (waiting.has(rec.tx) || now - rec.at < 200_000) continue; // 200 s: past the longest foreground wait of any tab
    const s = await S.waitSettled(rec.chainId, rec.tx, { token: rec.address, owner: rec.owner }, 50, async () => undefined);
    if (s) {
      finalise(rec.tx, s);
      continue;
    }
    // Past the router deadline / blockhash life it can no longer fill: stop waiting (only when the network answers).
    const life = rec.chainId === 'solana' ? 10 * 60_000 : (st.limits.deadlineMin + 15) * 60_000;
    if (now - rec.at < life || !(await S.nativeBalance(rec.chainId, rec.owner).then(() => true, () => false))) continue;
    st.settling = st.settling.filter((x) => x.tx !== rec.tx);
    const row = st.log.find((l) => l.tx === rec.tx);
    if (row && !row.outText.includes('never confirmed')) row.outText += ' — never confirmed, check your wallet';
    rearm(rec);
    save();
  }
}

/** Sends the prepared trade through the user's wallet; logs it; returns what settled. */
async function execute(p: Prepared, onStep: (t: string) => void, ctx: TradeCtx): Promise<{ entry: R.LogEntry; settled?: S.Settled }> {
  const rule = ctx.rule;
  if (RT() === 'desktop') throw new Error('Open the web version in a browser to sign (desktop app has no wallet extensions)');
  if (RT() === 'worker') throw new Error('The alert engine never trades');
  if (p.guard.length) throw new Error(p.guard.join(' · '));
  const c = S.tradeChain(p.chainId)!;
  const wal = await walletFor(p.chainId);
  if (p.owner && !W.sameAddr(p.owner, wal.address)) throw new Error(`The connected wallet ${short(wal.address)} is not the position's wallet ${short(p.owner)}`);
  let q = p.q;
  if (!S.quoteFresh(q)) {
    onStep('Refreshing the quote…');
    q = c.kind === 'sol' ? await S.quoteSol(p.side, p.address, q.amountIn, q.slippagePct, q.taxPct) : await S.quoteEvm(p.chainId, p.side, p.address, q.amountIn, q.slippagePct, q.taxPct);
    const lim = R.checkLimits({ side: p.side, chainId: p.chainId, usd: p.usd, slippagePct: q.slippagePct, impactPct: q.impactPct, taxPct: p.taxPct }, st);
    if (p.side === 'buy' && lim.length) throw new Error(lim.join(' · '));
  }
  const inText = p.side === 'buy' ? `${amt(S.fromUnits(q.amountIn, c.decimals))} ${c.native}` : `${amt(S.fromUnits(q.amountIn, p.decimals))} ${p.symbol}`;
  const outText = p.side === 'buy' ? `≈ ${amt(S.fromUnits(q.amountOut, p.decimals))} ${p.symbol} (min ${amt(S.fromUnits(q.minOut, p.decimals))})` : `≈ ${amt(S.fromUnits(q.amountOut, c.decimals))} ${c.native} (min ${amt(S.fromUnits(q.minOut, c.decimals))})`;
  const entry: R.LogEntry = { at: Date.now(), chainId: p.chainId, side: p.side, symbol: p.symbol, address: p.address, wallet: wal.address, tx: '', status: 'sent', inText, outText, usd: p.usd, rule, impactPct: q.impactPct };
  let send: () => Promise<string>;
  if (c.kind === 'evm') {
    const ev = sess.evm!;
    const allowance = p.side === 'sell' ? await S.evmAllowance(p.chainId, p.address, ev.address, c.router!) : 0n;
    const plan = S.evmPlan(q, ev.address, st.limits.deadlineMin, allowance);
    if (plan.approve) {
      onStep('Step 1/2: approve the router in your wallet (exact amount)…');
      const h = await W.evmSend(ev.w, { from: ev.address, to: plan.approve.to, data: plan.approve.data });
      const ap: R.LogEntry = { at: Date.now(), chainId: p.chainId, side: 'approve', symbol: p.symbol, address: p.address, wallet: ev.address, tx: h, status: 'sent', inText: `${amt(S.fromUnits(q.amountIn, p.decimals))} ${p.symbol}`, outText: `allowance for ${c.dex} router`, rule };
      st.log.unshift(ap);
      save();
      onStep('Waiting for the approval to confirm…');
      const s = await S.waitSettled(p.chainId, h, { token: p.address, owner: ev.address });
      ap.status = s ? (s.ok ? 'confirmed' : 'failed') : 'unknown';
      if (s) ap.feeText = `${amt(S.fromUnits(s.fee, 18))} ${c.native}`;
      if (s) ap.feeUsd = S.fromUnits(s.fee, 18) * p.nativeUsd;
      save();
      if (!s?.ok) throw new Error('The approval did not confirm — sell not sent');
    }
    onStep(`${plan.approve ? 'Step 2/2: ' : ''}confirm the swap in your wallet…`);
    send = () => W.evmSend(ev.w, { from: ev.address, to: plan.swap.to, data: plan.swap.data, value: plan.swap.value });
  } else {
    onStep('Building the Jupiter transaction…');
    const j = await S.jupSwapTx(q, wal.address);
    if (j.simError) throw new Error(`Jupiter's simulation failed: ${j.simError}`);
    onStep('Confirm the swap in your wallet…');
    send = () => W.solSignAndSend(sess.sol!.w, j.tx);
  }
  return settleTrade(p, q, entry, ctx, onStep, send);
}

// ── Unattended hot-wallet execution (path B: TradeMax signs, within limits) ──
// Unlike execute() above (the user signs in their extension), this signs with the loaded hot key and broadcasts via
// the public RPCs. It is reached ONLY when st.armed && st.autoSign==='unattended' && a matching hot key is loaded, and
// it re-checks limits + guard through the single gate R.mayAutoExecute right before signing. On any block/failure the
// caller falls back to the approve-each prompt, so a tripped limit never traps a position.

let autoBusy = false;

async function executeHot(p: Prepared, onStep: (t: string) => void, ctx: TradeCtx): Promise<{ entry: R.LogEntry; settled?: S.Settled }> {
  const rule = ctx.rule;
  const c = S.tradeChain(p.chainId)!;
  const signer = c.kind === 'evm' ? HW.hotEvm() : HW.hotSol();
  if (!signer) throw new Error('No hot-wallet key loaded for this chain');
  const owner = signer.address;
  if (p.owner && !W.sameAddr(p.owner, owner)) throw new Error(`Hot wallet ${short(owner)} is not the position's wallet ${short(p.owner)}`);
  // Single enforcement point — identical limits/guard as the approve path, re-evaluated against the latest state.
  let q = p.q;
  if (!S.quoteFresh(q)) {
    onStep('Refreshing the quote…');
    q = c.kind === 'sol' ? await S.quoteSol(p.side, p.address, q.amountIn, q.slippagePct, q.taxPct) : await S.quoteEvm(p.chainId, p.side, p.address, q.amountIn, q.slippagePct, q.taxPct);
  }
  const dec = R.mayAutoExecute({ side: p.side, chainId: p.chainId, usd: p.usd, slippagePct: q.slippagePct, impactPct: q.impactPct, taxPct: p.taxPct }, st, p.guardInput);
  if (!dec.ok) throw new Error(`Auto-sign blocked (limits/safety): ${dec.reasons.join(' · ')}`);
  const inText = p.side === 'buy' ? `${amt(S.fromUnits(q.amountIn, c.decimals))} ${c.native}` : `${amt(S.fromUnits(q.amountIn, p.decimals))} ${p.symbol}`;
  const outText = p.side === 'buy' ? `≈ ${amt(S.fromUnits(q.amountOut, p.decimals))} ${p.symbol} (min ${amt(S.fromUnits(q.minOut, p.decimals))})` : `≈ ${amt(S.fromUnits(q.amountOut, c.decimals))} ${c.native} (min ${amt(S.fromUnits(q.minOut, c.decimals))})`;
  const entry: R.LogEntry = { at: Date.now(), chainId: p.chainId, side: p.side, symbol: p.symbol, address: p.address, wallet: owner, tx: '', status: 'sent', inText, outText, usd: p.usd, rule: rule ? `${rule} (auto)` : 'auto', impactPct: q.impactPct };
  let send: () => Promise<string>;
  let tx: string;
  if (c.kind === 'evm') {
    const sg = signer as HW.EvmHotSigner;
    const rpc: HW.EvmRpc = (m, pr) => S.evmRpc(p.chainId, m, pr);
    const allowance = p.side === 'sell' ? await S.evmAllowance(p.chainId, p.address, owner, c.router!) : 0n;
    const plan = S.evmPlan(q, owner, st.limits.deadlineMin, allowance);
    if (plan.approve) {
      onStep('Auto-signing the approval…');
      const txa = sg.signTx(await HW.buildEip1559({ rpc, chainId: c.evm!, from: owner, to: plan.approve.to, data: plan.approve.data, value: 0n }));
      const ah = txa.hash;
      const ap: R.LogEntry = { at: Date.now(), chainId: p.chainId, side: 'approve', symbol: p.symbol, address: p.address, wallet: owner, tx: ah, status: 'sent', inText: `${amt(S.fromUnits(q.amountIn, p.decimals))} ${p.symbol}`, outText: `allowance for ${c.dex} router`, rule: rule ? `${rule} (auto)` : 'auto' };
      st.log.unshift(ap);
      save();
      // A lost answer is not a refusal: the hash is known, so look for it on the chain either way.
      const sent = await S.evmRpc(p.chainId, 'eth_sendRawTransaction', [txa.raw]).then(() => true, () => false);
      const s = await S.waitSettled(p.chainId, ah, { token: p.address, owner }, sent ? undefined : 45_000);
      ap.status = s ? (s.ok ? 'confirmed' : 'failed') : 'unknown';
      if (s) {
        ap.feeText = `${amt(S.fromUnits(s.fee, 18))} ${c.native}`;
        ap.feeUsd = S.fromUnits(s.fee, 18) * p.nativeUsd;
      }
      save();
      if (!s?.ok) throw new Error('The approval did not confirm — sell not sent');
    }
    onStep('Auto-signing the swap…');
    const build = () => HW.buildEip1559({ rpc, chainId: c.evm!, from: owner, to: plan.swap.to, data: plan.swap.data, value: plan.swap.value });
    // Right after an approval another public node may not have seen it yet and predicts a revert: ask again shortly.
    let built = await build().catch((e: unknown) => (plan.approve ? undefined : Promise.reject(e)));
    for (let i = 0; !built; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      built = await build().catch((e: unknown) => (i < 2 ? undefined : Promise.reject(e)));
    }
    const txs = sg.signTx(built);
    tx = txs.hash;
    send = () => S.evmRpc(p.chainId, 'eth_sendRawTransaction', [txs.raw]).then(String);
  } else {
    const sg = signer as HW.SolHotSigner;
    onStep('Building the Jupiter transaction…');
    const j = await S.jupSwapTx(q, owner);
    if (j.simError) throw new Error(`Jupiter's simulation failed: ${j.simError}`);
    onStep('Auto-signing the swap…');
    const raw = sg.sign(j.tx);
    tx = HW.solSignatureOf(raw);
    send = () => S.solSendRaw(raw);
  }
  return settleTrade(p, q, entry, ctx, onStep, send, tx);
}

/** Whether the unattended hot wallet may auto-sign for this chain's connected owner right now. */
function hotCanAuto(chainId: string, owner?: string): boolean {
  const kind = S.tradeChain(chainId)?.kind;
  if (!kind || !st.armed || st.autoSign !== 'unattended') return false;
  return HW.canAutoSign(kind, owner ?? HW.hotAddress(kind));
}

/** Auto-sign a rule-triggered exit. 'sold' / 'sent' (not confirmed yet) when handled; false → approve-each prompt. */
async function autoExit(pos: R.Position, trig: R.Trigger): Promise<'sold' | 'sent' | false> {
  if (autoBusy || !hotCanAuto(pos.chainId, pos.owner)) return false;
  autoBusy = true;
  try {
    const bal = await S.tokenBalance(pos.chainId, pos.address, pos.owner);
    const amount = R.sellAmount(pos, trig.sellPct, bal);
    if (amount <= 0n) {
      applySell(pos.id, 0n, trig.keys);
      return 'sold';
    }
    const prep = await prepare({ side: 'sell', chainId: pos.chainId, address: pos.address, amountRaw: amount, slippagePct: st.limits.maxSlippagePct, owner: pos.owner });
    const reason = R.reasonOf(trig, pos.rules);
    const r = await executeHot(prep, () => undefined, { reason, rule: reason, posId: pos.id, keys: trig.keys });
    if (r.entry.status === 'failed') throw new Error('the sell failed on the chain, nothing was sold');
    return r.entry.status === 'confirmed' ? 'sold' : 'sent';
  } catch (e) {
    engineMsg = `Auto-exit ${pos.symbol}: ${errText(e)} — falling back to approval`;
    return false;
  } finally {
    autoBusy = false;
  }
}

/** Auto-sign an early-entry buy (from autoEntry's 'trademax:coin-trade' ticket). Returns true when handled. */
async function autoBuy(chainId: string, address: string, usd: number): Promise<boolean> {
  // Another auto-trade is still confirming: wait for it instead of dropping this buy (one at a time, limits re-checked).
  for (let i = 0; autoBusy && i < 240; i++) await new Promise((r) => setTimeout(r, 1000));
  if (autoBusy || !hotCanAuto(chainId)) return false;
  autoBusy = true;
  const kind = S.tradeChain(chainId)!.kind;
  const owner = HW.hotAddress(kind)!;
  try {
    const prep = await prepare({ side: 'buy', chainId, address, usd: Math.min(usd || st.limits.perTradeUsd, st.limits.perTradeUsd), slippagePct: Math.min(st.limits.maxSlippagePct, 2), owner });
    const r = await executeHot(prep, () => undefined, { reason: 'auto-entry', rule: 'auto-entry' });
    if (r.entry.status === 'failed') throw new Error('the buy failed on the chain, nothing was bought');
    engineMsg = r.entry.status === 'confirmed' ? `Auto-bought ${prep.symbol} (${usd20(prep.usd)})` : `Auto-buy ${prep.symbol} sent, not confirmed yet: it is added once the chain confirms it`;
    render();
    return true;
  } catch (e) {
    engineMsg = `Auto-buy ${short(address)}: ${errText(e)}`;
    render();
    return false;
  } finally {
    autoBusy = false;
  }
}
const usd20 = (v: number) => `$${v.toFixed(2)}`;

/** Confirmed real trade → 'trademax:coin-trade-done' for the journal. */
function emitDone(rec: R.Settling, row: R.LogEntry, raw: bigint, pos?: R.Position): void {
  const fees = (row.feeUsd ?? 0) + st.log.filter((l) => l.side === 'approve' && l.address === rec.address && row.at - l.at < 15 * 60_000 && l.at <= row.at).slice(0, 1).reduce((a, l) => a + (l.feeUsd ?? 0), 0);
  R.emitCoinTrade(
    R.realTradeDetail({ side: rec.side, chainId: rec.chainId, address: rec.address, symbol: rec.symbol, pairAddress: rec.pairAddress, qty: S.fromUnits(raw, rec.decimals), usd: row.usd ?? rec.usd, feesUsd: row.feeUsd === undefined ? undefined : fees, taxPct: rec.taxPct, slippagePct: rec.slippagePct, txHash: rec.tx, ts: row.at, reason: rec.reason, positionId: pos?.id, entryUsd: pos?.entryUsd }),
  );
}

function openPosition(rec: R.Settling, qty: bigint): R.Position {
  const tokens = S.fromUnits(qty, rec.decimals);
  const entryUsd = tokens > 0 ? rec.usd / tokens : 0;
  const pos: R.Position = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    chainId: rec.chainId,
    address: rec.address,
    symbol: rec.symbol,
    pairAddress: rec.pairAddress,
    owner: rec.owner,
    decimals: rec.decimals,
    qtyRaw: qty.toString(),
    soldRaw: '0',
    entryUsd,
    costUsd: rec.usd,
    openedAt: rec.at,
    highUsd: entryUsd,
    highLiqUsd: rec.liquidityUsd,
    rules: R.cloneRules(st.defaults),
    done: [],
    status: 'open',
    origin: 'trade',
  };
  st.positions.unshift(pos);
  save();
  return pos;
}

function applySell(posId: string | undefined, sold: bigint, keys: string[]): void {
  const pos = st.positions.find((x) => x.id === posId);
  if (!pos) return;
  pos.soldRaw = (BigInt(pos.soldRaw || '0') + sold).toString();
  pos.done = [...new Set([...pos.done, ...keys])];
  if (R.remainingPct(pos) <= 0.01) pos.status = 'closed';
  st.pending = st.pending.filter((x) => x.posId !== posId || !keys.some((k) => x.keys.includes(k)));
  save();
}

// ── Trade window ────────────────────────────────────────────────────────────

let tradeTarget: { chainId: string; address: string; side?: 'buy' | 'sell' } | undefined;

function buildTrade(body: HTMLElement): () => void {
  body.innerHTML = '<div class="ct-root"></div>';
  const root = body.firstElementChild as HTMLElement;
  guardInputs(root);
  let prep: Prepared | undefined;
  let status = '';
  let side: 'buy' | 'sell' = tradeTarget?.side ?? 'buy';
  let chainId = tradeTarget?.chainId && S.tradeChain(tradeTarget.chainId) ? tradeTarget.chainId : 'solana';
  let address = tradeTarget?.address ?? '';
  let usdIn = Math.min(st.limits.perTradeUsd, 25);
  let sellPct = 100;
  let slip = Math.min(st.limits.maxSlippagePct, 2);
  let override = false;
  const draw = () => {
    const rt = RT();
    const c = S.tradeChain(chainId)!;
    const blockers = prep ? [...prep.guard, ...prep.limits.filter((l) => !(prep!.side === 'sell' && override && R.SELL_OVERRIDABLE.test(l)))] : [];
    const canSend = !!prep && !blockers.length && rt === 'web' && !busy;
    root.innerHTML = `
      ${rt === 'desktop' ? desktopNotice() : ''}
      ${!st.armed ? '<div class="ct-warn">Real trading is <b>off</b>. Quotes work; sending needs the arming switch in <a href="#" data-ct-go="coin-trade-rules">Auto rules</a>.</div>' : ''}
      <div class="ct-bar">
        <div class="ct-seg"><button data-side="buy" class="${side === 'buy' ? 'on' : ''}">Buy</button><button data-side="sell" class="${side === 'sell' ? 'on sell' : ''}">Sell</button></div>
        <select data-k="chain" title="Chains with a real-trading route">${Object.values(S.TRADE_CHAINS).map((x) => `<option value="${x.id}" ${x.id === chainId ? 'selected' : ''} ${st.limits.chains.includes(x.id) ? '' : 'disabled'}>${esc(x.label)} · ${esc(x.dex)}</option>`).join('')}</select>
        <input data-k="addr" class="ct-addr" placeholder="Token address" value="${esc(address)}" spellcheck="false" autocomplete="off">
      </div>
      <div class="ct-bar">
        ${side === 'buy' ? `<label class="ct-lab" title="USD value of ${c.native} to spend (converted at the live ${c.native} price). Per-trade max $${st.limits.perTradeUsd}">Spend $ <input data-k="usd" type="number" min="1" step="1" value="${usdIn}"></label>` : `<label class="ct-lab" title="Percent of the wallet's balance of this token to sell">Sell % <input data-k="pct" type="number" min="1" max="100" step="1" value="${sellPct}"></label>`}
        <label class="ct-lab" title="Worst price you accept vs the quote. Expected token tax is added on top so fee-on-transfer tokens do not revert. Your max: ${st.limits.maxSlippagePct} %">Slippage % <input data-k="slip" type="number" min="0.1" max="50" step="0.1" value="${slip}"></label>
        <button class="ct-go" data-ct-quote ${busy ? 'disabled' : ''}>Check & quote</button>
      </div>
      ${status ? `<div class="ct-status">${esc(status)}</div>` : ''}
      ${prep ? quoteCard(prep, blockers, override) : '<div class="ct-mut ct-pad">Quote first: TradeMax checks the deep scan, the buy/sell test, taxes, price impact and your limits before anything can be signed.</div>'}
      <div class="ct-row ct-end">
        <button class="ct-sign ${side === 'sell' ? 'sell' : ''}" data-ct-send ${canSend ? '' : 'disabled'} title="${canSend ? 'Opens your wallet: review and sign there' : esc(blockers[0] ?? (rt !== 'web' ? 'Open in browser to sign' : 'Quote first'))}">${side === 'buy' ? 'Buy' : 'Sell'} — sign in wallet</button>
      </div>
      <div class="ct-foot">Quotes are estimates; the pool can move before the transaction lands. Meme coins can go to zero. Not financial advice.</div>`;
  };
  const read = () => {
    const v = (k: string) => (root.querySelector<HTMLInputElement>(`[data-k="${k}"]`)?.value ?? '').trim();
    chainId = v('chain') || chainId;
    address = v('addr');
    if (side === 'buy') usdIn = Number(v('usd')) || 0;
    else sellPct = Math.max(1, Math.min(100, Number(v('pct')) || 100));
    slip = Number(v('slip')) || slip;
  };
  const doQuote = async () => {
    read();
    busy = 'quote';
    status = 'Checking the token (deep scan, buy/sell test) and quoting…';
    prep = undefined;
    override = false;
    draw();
    try {
      let amountRaw: bigint | undefined;
      let owner: string | undefined;
      if (side === 'sell') {
        if (RT() !== 'web') throw new Error('Selling needs the connected wallet: open in browser');
        const w = await walletFor(chainId);
        owner = w.address;
        amountRaw = S.pctOf(await S.tokenBalance(chainId, address, w.address), sellPct);
      }
      prep = await prepare({ side, chainId, address, usd: usdIn, amountRaw, slippagePct: slip, owner });
      status = '';
    } catch (e) {
      status = errText(e);
    } finally {
      busy = '';
      draw();
    }
  };
  const doSend = async () => {
    if (!prep) return;
    const p = prep;
    busy = 'send';
    draw();
    try {
      const pos = p.side === 'sell' ? st.positions.find((x) => x.status === 'open' && x.chainId === p.chainId && x.address.toLowerCase() === p.address.toLowerCase() && !!p.owner && W.sameAddr(x.owner, p.owner)) : undefined;
      const r = await execute(p, (t) => ((status = t), draw()), { reason: 'manual', posId: pos?.id, keys: [] });
      status = `${r.entry.status === 'confirmed' ? '✓ Confirmed' : r.entry.status === 'failed' ? '✗ Failed on chain' : 'Sent (confirmation not seen yet: it is applied once the chain confirms it)'} — see Trade log. ${p.side === 'buy' && r.entry.status === 'confirmed' ? 'Exit rules from Auto rules were attached.' : ''}`;
      prep = undefined;
    } catch (e) {
      status = errText(e);
    } finally {
      busy = '';
      draw();
    }
  };
  root.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button,a,input[type=checkbox]');
    if (!t) return;
    if (t.dataset.ctGo) return (e.preventDefault(), openMini(t.dataset.ctGo));
    if (t.hasAttribute('data-ct-open-web')) return (e.preventDefault(), openWeb());
    if (t.dataset.side) {
      read();
      side = t.dataset.side as 'buy' | 'sell';
      prep = undefined;
      status = '';
      return draw();
    }
    if (t.hasAttribute('data-ct-override')) {
      override = (t as HTMLInputElement).checked;
      return draw();
    }
    if (t.hasAttribute('data-ct-quote')) return void doQuote();
    if (t.hasAttribute('data-ct-send')) return void doSend();
  });
  root.addEventListener('change', (e) => {
    if ((e.target as HTMLElement).dataset.k === 'chain') {
      read();
      prep = undefined;
      draw();
    }
  });
  const onTarget = () => {
    if (!tradeTarget) return;
    chainId = S.tradeChain(tradeTarget.chainId) ? tradeTarget.chainId : chainId;
    address = tradeTarget.address;
    if (tradeTarget.side) side = tradeTarget.side;
    prep = undefined;
    status = S.tradeChain(tradeTarget.chainId) ? '' : `${chainOf(tradeTarget.chainId).label} has no real-trading route yet`;
    draw();
  };
  document.addEventListener('trademax:coin-trade-target', onTarget);
  draw();
  const keep = () => {
    const a = document.activeElement;
    if (busy || (a && root.contains(a) && /^(INPUT|SELECT)$/.test(a.tagName))) return;
    read();
    draw();
  };
  views.add(keep);
  return () => {
    views.delete(keep);
    document.removeEventListener('trademax:coin-trade-target', onTarget);
  };
}

function quoteCard(p: Prepared, blockers: string[], override: boolean): string {
  const c = S.tradeChain(p.chainId)!;
  const outDec = p.side === 'buy' ? p.decimals : c.decimals;
  const outSym = p.side === 'buy' ? p.symbol : c.native;
  const inDec = p.side === 'buy' ? c.decimals : p.decimals;
  const inSym = p.side === 'buy' ? c.native : p.symbol;
  const overridable = p.side === 'sell' && p.limits.some((l) => R.SELL_OVERRIDABLE.test(l)) && !p.limits.some((l) => !R.SELL_OVERRIDABLE.test(l));
  const checks = p.side === 'buy' ? ['Deep scan verdict', 'Buy/sell test'] : [];
  return `<div class="ct-card">
    <div class="ct-h">${esc(p.symbol)} <small>${esc(chainLabel(p.chainId))} · ${esc(p.q.route)}</small></div>
    <div class="ct-grid">
      <span title="Amount sent to the swap">You pay</span><b>${amt(S.fromUnits(p.q.amountIn, inDec))} ${esc(inSym)} <small>${usd(p.side === 'buy' ? p.usd : undefined)}</small></b>
      <span title="What the pool returns for this amount now (estimate, before the token's own tax)">Expected</span><b>${amt(S.fromUnits(p.q.amountOut, outDec))} ${esc(outSym)}${p.side === 'sell' ? ` <small>${usd(p.usd)}</small>` : ''}</b>
      <span title="The swap reverts if you would get less than this: expected × (1 − tax) × (1 − slippage)">Minimum out</span><b>${amt(S.fromUnits(p.q.minOut, outDec))} ${esc(outSym)}</b>
      <span title="How much worse this size fills than a tiny trade on the same route">Price impact</span><b class="${p.q.impactPct > st.limits.maxImpactPct ? 'ct-bad' : ''}">${p.q.impactPct.toFixed(2)} %</b>
      <span title="Token tax from the deep scan / buy-sell test (estimate; owners can change it)">${p.side === 'buy' ? 'Buy' : 'Sell'} tax</span><b class="${(p.taxPct ?? 0) > st.limits.maxTaxPct ? 'ct-bad' : ''}">${p.taxPct === undefined ? 'unknown' : `${p.taxPct} %`}</b>
      <span title="Live price and pool liquidity (DexScreener)">Price · liquidity</span><b>${R.fmtUsdPx(p.priceUsd)} · ${usd(p.liquidityUsd)}</b>
    </div>
    ${checks.length ? `<div class="ct-checks">${checks.map((n) => { const bad = p.guard.find((g) => g.startsWith(n === 'Deep scan verdict' ? 'Deep scan' : 'Buy/sell')); return `<span class="${bad ? 'ct-bad' : 'ct-ok'}">${bad ? '✗' : '✓'} ${esc(bad ?? n)}</span>`; }).join('')}</div>` : ''}
    ${blockers.length ? `<ul class="ct-block">${blockers.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : '<div class="ct-ok">✓ Within your limits and safety checks</div>'}
    ${overridable ? `<label class="ct-chk ct-warnline"><input type="checkbox" data-ct-override ${override ? 'checked' : ''}> Sell anyway — I accept the slippage / impact / tax above my limits (sells only)</label>` : ''}
  </div>`;
}

// ── Prompt (Approve sell) ───────────────────────────────────────────────────

let promptEl: HTMLElement | undefined;
let promptMsg: Record<string, string> = {};
const snoozed = new Map<string, number>();

function renderPrompt(): void {
  if (RT() === 'worker' || typeof document === 'undefined') return;
  const list = st.pending.filter((p) => (snoozed.get(p.id) ?? 0) < Date.now());
  if (!list.length) {
    promptEl?.remove();
    promptEl = undefined;
    return;
  }
  if (!promptEl) {
    promptEl = document.createElement('div');
    promptEl.className = 'ct-prompt';
    promptEl.addEventListener('click', onPromptClick);
    document.body.append(promptEl);
  }
  promptEl.innerHTML = `<div class="ct-prompt-h">⚡ Exit rule triggered — approval needed <small>nothing sells without your wallet signature</small></div>${list
    .slice(0, 4)
    .map((p) => {
      const pos = st.positions.find((x) => x.id === p.posId);
      return `<div class="ct-prompt-i ${p.kind === 'rug' || p.kind === 'sl' ? 'hot' : ''}">
        <div><b>${esc(pos?.symbol ?? '?')}</b> <small>${esc(chainLabel(pos?.chainId ?? ''))}</small> · sell <b>${p.sellPct.toFixed(p.sellPct % 1 ? 1 : 0)} %</b> of the position · P/L <span class="${p.pnlPct >= 0 ? 'ct-ok' : 'ct-bad'}">${p.pnlPct >= 0 ? '+' : ''}${p.pnlPct.toFixed(1)} %</span></div>
        <div class="ct-mut">${esc(p.reason)}</div>
        ${promptMsg[p.id] ? `<div class="ct-status">${esc(promptMsg[p.id])}</div>` : ''}
        <div class="ct-row"><button class="ct-sign sell" data-ap="${esc(p.id)}" ${busy ? 'disabled' : ''}>${RT() === 'desktop' ? 'Open in browser to sign' : 'Approve sell'}</button><button class="ct-mini" data-snooze="${esc(p.id)}" title="Hide for 15 minutes">Later</button><button class="ct-mini" data-dismiss="${esc(p.id)}" title="Do not sell for this rule (re-arm it in Auto rules)">Dismiss</button></div>
      </div>`;
    })
    .join('')}${list.length > 4 ? `<div class="ct-mut">+${list.length - 4} more in Auto rules</div>` : ''}`;
}

function onPromptClick(e: Event): void {
  const t = (e.target as HTMLElement).closest<HTMLElement>('button');
  if (!t) return;
  if (t.dataset.snooze) {
    snoozed.set(t.dataset.snooze, Date.now() + 15 * 60_000);
    return renderPrompt();
  }
  if (t.dataset.dismiss) return dismiss(t.dataset.dismiss);
  if (t.dataset.ap) return void approve(t.dataset.ap);
}

function dismiss(id: string): void {
  const p = st.pending.find((x) => x.id === id);
  if (!p) return;
  const pos = st.positions.find((x) => x.id === p.posId);
  if (pos) pos.done = [...new Set([...pos.done, ...p.keys])];
  st.pending = st.pending.filter((x) => x.id !== id);
  save();
}

async function approve(id: string): Promise<void> {
  const p = st.pending.find((x) => x.id === id);
  const pos = p && st.positions.find((x) => x.id === p.posId);
  if (!p || !pos) return;
  if (RT() === 'desktop') return openWeb();
  if (busy) return;
  busy = 'approve';
  const say = (t: string) => ((promptMsg[id] = t), renderPrompt());
  try {
    if (!st.armed) throw new Error('Real trading is off — arm it in Coin → Auto rules first');
    if (st.settling.some((x) => x.posId === pos.id)) throw new Error('A sell for this position is still waiting for confirmation');
    const wal = await walletFor(pos.chainId);
    if (!W.sameAddr(wal.address, pos.owner)) throw new Error(`Connect the position's wallet ${short(pos.owner)} (connected: ${short(wal.address)})`);
    say('Preparing the exact sell…');
    const bal = await S.tokenBalance(pos.chainId, pos.address, wal.address);
    const amount = R.sellAmount(pos, p.sellPct, bal);
    if (amount <= 0n) {
      applySell(pos.id, 0n, p.keys);
      throw new Error('The wallet holds none of this token any more — rule marked done');
    }
    const prep = await prepare({ side: 'sell', chainId: pos.chainId, address: pos.address, amountRaw: amount, slippagePct: st.limits.maxSlippagePct, owner: pos.owner });
    const hard = prep.limits.filter((l) => !R.SELL_OVERRIDABLE.test(l));
    if (hard.length) throw new Error(hard.join(' · '));
    if (prep.limits.length && !confirm(`${prep.limits.join('\n')}\n\nSell ${prep.symbol} anyway? Expected ≈ ${usd(prep.usd)} (estimate). Your wallet still asks you to sign.`)) throw new Error('Not sent');
    const reason = R.reasonOf(p, pos.rules);
    const r = await execute(prep, say, { reason, rule: reason, posId: pos.id, keys: p.keys });
    if (r.entry.status === 'failed') throw new Error('The sell failed on the chain — nothing was sold. You can approve it again.');
    if (r.entry.status === 'unknown') throw new Error('Sent, not confirmed yet: this prompt closes once the chain confirms it.');
    delete promptMsg[id];
  } catch (e) {
    say(errText(e));
  } finally {
    busy = '';
    render();
  }
}

// ── Engine ──────────────────────────────────────────────────────────────────

const FIRED = 'trademax.coin.trade.fired';
const firedMem = new Set<string>(
  (() => {
    try {
      return JSON.parse(sessionStorage.getItem(FIRED) ?? '[]') as string[];
    } catch {
      return [];
    }
  })(),
);
let timer: ReturnType<typeof setInterval> | undefined;
let ticking = false;

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    if (st.settling.length) await recheckSettling();
    const open = st.positions.filter((p) => p.status === 'open');
    if (!open.length) return void (engineMsg = 'No open positions');
    // Prices no older than one polling step (the shared 60 s cache is too slow for a stop-loss).
    const pairs = await dexTokens(open.map((p) => ({ chainId: p.chainId, address: p.address })), Math.min(60_000, Math.max(10_000, st.pollSec * 800)));
    const noPrice: string[] = [];
    const now = Date.now();
    let changed = false;
    for (const pos of open) {
      const mine = pairs.filter((x) => x.chainId === pos.chainId && x.address.toLowerCase() === pos.address.toLowerCase());
      const pr = mine.find((x) => pos.pairAddress && x.pairAddress.toLowerCase() === pos.pairAddress.toLowerCase()) ?? mine.sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
      if (!pr || !(pr.priceUsd > 0)) {
        noPrice.push(pos.symbol);
        continue;
      }
      const snap: R.Snap = { priceUsd: pr.priceUsd, liquidityUsd: liqOf(pr), now };
      lastSnap.set(pos.id, snap);
      if (R.trackHighs(pos, snap)) changed = true;
      if (st.settling.some((x) => x.posId === pos.id)) continue; // a sell for it is still confirming
      const trig = R.evaluate(pos, snap);
      if (!trig) continue;
      const id = R.pendingId(pos.id, trig.keys);
      if (st.pending.some((x) => x.id === id) || firedMem.has(id)) continue;
      const auto = hotCanAuto(pos.chainId, pos.owner);
      if (auto && autoBusy) continue; // another auto-trade is confirming: this exit is tried again on the next check
      firedMem.add(id);
      try {
        sessionStorage.setItem(FIRED, JSON.stringify([...firedMem].slice(-500)));
      } catch {
        /* storage */
      }
      // Unattended + a matching hot key loaded → sign & send the exit now (within limits); else ask for approval.
      const autoSold = auto ? await autoExit(pos, trig) : false;
      if (!autoSold && RT() !== 'worker') {
        st.pending.unshift({ ...trig, id, posId: pos.id, at: now, priceUsd: snap.priceUsd, pnlPct: R.pnlPct(pos, snap.priceUsd) });
        changed = true;
      }
      if (st.notify) {
        const m = R.alertMessage(pos, trig, snap, chainLabel(pos.chainId), autoSold || undefined);
        notifyOut({ kind: 'strategy', source: 'Coin trade rules', title: m.title, body: m.body, status: autoSold === 'sold' ? 'AUTO-SOLD' : autoSold === 'sent' ? 'SELL SENT' : 'APPROVE SELL', symbol: pos.symbol, ts: now, dedupeKey: id });
      }
    }
    st.pending = st.pending.filter((x) => st.positions.some((p) => p.id === x.posId && p.status === 'open'));
    const checked = open.length - noPrice.length;
    engineMsg = `Checked ${checked} position${checked === 1 ? '' : 's'} at ${new Date(now).toLocaleTimeString()}${noPrice.length ? ` · ⚠ no price for ${noPrice.slice(0, 5).join(', ')}: rules not checked` : ''}`;
    if (changed) save();
    else render();
  } catch (e) {
    engineMsg = `Price check failed: ${errText(e)}`;
  } finally {
    ticking = false;
  }
}

function startEngine(): void {
  if (timer) clearInterval(timer);
  timer = setInterval(() => void tick(), Math.max(15, Math.min(300, st.pollSec)) * 1000);
  setTimeout(() => void tick(), 3000);
}

// ── Auto rules window ───────────────────────────────────────────────────────

function rulesSummary(r: R.RuleSet): string {
  const p: string[] = [];
  if (r.tp.length) p.push(`TP ${r.tp.map((s) => `${s.pct}%@${s.mult}×`).join(' ')}`);
  if (r.stopLossPct) p.push(`SL −${r.stopLossPct}%`);
  if (r.trail) p.push(`trail ${r.trail.dropPct}% after ${r.trail.activateMult}×`);
  if (r.timeStop) p.push(`time ${r.timeStop.hours}h <${r.timeStop.minMult}×`);
  if (r.rug) p.push(`rug LP −${r.rug.liqDropPct}%`);
  return p.join(' · ') || 'no rules';
}

function ruleEditor(r: R.RuleSet, id: string): string {
  const n = (k: string, v: number | undefined, tip: string, step = 'any') => `<input type="number" data-r="${id}:${k}" value="${v ?? ''}" step="${step}" title="${esc(tip)}">`;
  const on = (k: string, v: boolean, label: string, tip: string) => `<label class="ct-chk" title="${esc(tip)}"><input type="checkbox" data-r="${id}:${k}" ${v ? 'checked' : ''}> ${label}</label>`;
  return `<div class="ct-rules" data-rules="${id}">
    <div class="ct-rl"><b title="Sell a part of the ORIGINAL size each time the price reaches a multiple of your entry">Take-profit ladder</b>
      ${r.tp.map((s, i) => `<span class="ct-step">sell ${n(`tp${i}pct`, s.pct, 'Percent of the original position', '1')}% at ${n(`tp${i}mult`, s.mult, 'Multiple of the entry price (2 = 2×)', '0.1')}× <button class="ct-x" data-rdel="${id}:${i}" title="Remove step">×</button></span>`).join('')}
      <button class="ct-mini" data-radd="${id}" ${r.tp.length >= 6 ? 'disabled' : ''}>+ step</button></div>
    <div class="ct-rl">${on('slOn', !!r.stopLossPct, 'Stop-loss', 'Sell everything when the price falls this far below entry')} at −${n('sl', r.stopLossPct || 35, 'Percent below entry', '1')}%</div>
    <div class="ct-rl">${on('trOn', !!r.trail, 'Trailing stop', 'After the price reached the activation multiple, sell everything on a fall of this % from the highest price since')} after ${n('trA', r.trail?.activateMult ?? 1.5, 'Activation multiple', '0.1')}×, drop ${n('trD', r.trail?.dropPct ?? 25, 'Percent off the high', '1')}%</div>
    <div class="ct-rl">${on('tsOn', !!r.timeStop, 'Time stop', 'After this many hours, sell everything if the price is still below the multiple')} after ${n('tsH', r.timeStop?.hours ?? 48, 'Hours since entry', '1')} h if below ${n('tsM', r.timeStop?.minMult ?? 1.1, 'Multiple of entry', '0.05')}×</div>
    <div class="ct-rl">${on('rgOn', !!r.rug, 'Rug guard', 'Sell everything when the pool liquidity falls this % from its peak since entry (DexScreener liquidity)')} liquidity −${n('rg', r.rug?.liqDropPct ?? 40, 'Percent drop from peak', '1')}%</div>
  </div>`;
}

function readRules(root: HTMLElement, id: string, old: R.RuleSet): R.RuleSet {
  const v = (k: string) => root.querySelector<HTMLInputElement>(`[data-r="${id}:${k}"]`);
  const num = (k: string) => Number(v(k)?.value);
  const chk = (k: string) => !!v(k)?.checked;
  return {
    tp: old.tp.map((_, i) => ({ pct: num(`tp${i}pct`), mult: num(`tp${i}mult`) })),
    stopLossPct: chk('slOn') ? num('sl') : undefined,
    trail: chk('trOn') ? { activateMult: num('trA'), dropPct: num('trD') } : undefined,
    timeStop: chk('tsOn') ? { hours: num('tsH'), minMult: num('tsM') } : undefined,
    rug: chk('rgOn') ? { liqDropPct: num('rg') } : undefined,
  };
}

function buildRules(body: HTMLElement): () => void {
  body.innerHTML = '<div class="ct-root"></div>';
  const root = body.firstElementChild as HTMLElement;
  guardInputs(root);
  let editing = '';
  let err = '';
  let track = false;
  let trackMsg = '';
  const draw = () => {
    if (root.contains(document.activeElement) && document.activeElement?.tagName === 'INPUT' && (document.activeElement as HTMLInputElement).type !== 'checkbox') return;
    const L = st.limits;
    const open = st.positions.filter((p) => p.status === 'open');
    const web = (globalThis as { trademaxWeb?: { status(): { worker: boolean } } }).trademaxWeb;
    const eng = RT() === 'desktop' ? 'Desktop app: rules are watched while the app runs.' : web ? (web.status().worker ? '✓ Server alert engine running 24/7: rules are watched and notified even with no browser open.' : 'Server alert engine not connected: rules are watched only while this page is open.') : '';
    const lim = (k: keyof R.Limits, label: string, tip: string, step = '1') => `<label class="ct-lab" title="${esc(tip)}">${label} <input type="number" data-lim="${k}" value="${L[k] as number}" step="${step}" min="0"></label>`;
    root.innerHTML = `
      <div class="ct-card ct-arm ${st.armed ? 'armed' : ''}">
        <label class="ct-switch" title="Off by default. While off, quotes work but nothing can be sent to a wallet."><input type="checkbox" data-arm ${st.armed ? 'checked' : ''}><span></span> Real trading ${st.armed ? `<b>ARMED</b> <small>since ${esc(time(st.armedAt ?? Date.now()))}</small>` : '<b>off</b>'}</label>
        <div class="ct-mut">Real money. Every trade still needs your signature in the wallet — TradeMax never signs and never auto-sells. Meme coins can lose 100 % in minutes; rules are best-effort (price checks every ${st.pollSec} s, DexScreener data). Not financial advice.</div>
      </div>
      <div class="ct-card"><div class="ct-h">Limits <small>checked before every trade</small></div><div class="ct-bar ct-wrap">
        ${lim('perTradeUsd', 'Per trade $', 'Maximum USD value of one buy')}
        ${lim('dailyUsd', 'Daily $', 'Maximum USD spent on buys in any 24 hours')}
        ${lim('maxSlippagePct', 'Max slippage %', 'Highest slippage you may set; sells triggered by rules use this value', '0.1')}
        ${lim('maxImpactPct', 'Max impact %', 'Refuse trades whose price impact (size vs pool) is above this', '0.1')}
        ${lim('maxTaxPct', 'Max tax %', 'Refuse tokens whose buy / sell tax is above this')}
        ${lim('deadlineMin', 'Deadline min', 'EVM swaps revert if not mined within this many minutes')}
        <span class="ct-chains" title="Chains you allow real trades on">${Object.values(S.TRADE_CHAINS).map((c) => `<label class="ct-chk"><input type="checkbox" data-chain="${c.id}" ${L.chains.includes(c.id) ? 'checked' : ''}> ${esc(c.label)}</label>`).join('')}</span>
      </div><div class="ct-mut">Spent on buys in the last 24 h: ${usd(R.spent24h(st.log))} of ${usd(L.dailyUsd)}</div></div>
      <div class="ct-card"><div class="ct-h">Default exit rules <small>attached to every new buy</small></div>${ruleEditor(st.defaults, 'def')}
        <div class="ct-row"><button class="ct-mini" data-rsave="def">Save defaults</button>${editing === '' && err ? `<span class="ct-bad">${esc(err)}</span>` : ''}</div></div>
      <div class="ct-card"><div class="ct-h">Watching <small>${esc(engineMsg)}</small></div>
        <div class="ct-row"><label class="ct-chk" title="Send triggers through Tools → Notifications (Telegram / WhatsApp / email)"><input type="checkbox" data-notify ${st.notify ? 'checked' : ''}> Notify triggers</label>
        <label class="ct-lab" title="How often prices are checked (15–300 s)">Every <input type="number" data-poll value="${st.pollSec}" min="15" max="300" step="5"> s</label>
        <button class="ct-mini" data-tick>Check now</button></div>
        <div class="ct-mut">${esc(eng)}</div></div>
      ${st.pending.length ? `<div class="ct-card ct-pend"><div class="ct-h">Waiting for your approval</div>${st.pending.map((p) => { const pos = st.positions.find((x) => x.id === p.posId); return `<div class="ct-row"><b>${esc(pos?.symbol ?? '?')}</b><span class="ct-mut">${esc(p.reason)}</span><span>sell ${p.sellPct.toFixed(0)} %</span><button class="ct-sign sell" data-ap="${esc(p.id)}">${RT() === 'desktop' ? 'Open in browser' : 'Approve sell'}</button><button class="ct-mini" data-dismiss="${esc(p.id)}">Dismiss</button></div>`; }).join('')}</div>` : ''}
      <div class="ct-card"><div class="ct-h">Positions <small>${open.length} open</small> <button class="ct-mini" data-track>${track ? 'Cancel' : '+ Track a holding'}</button></div>
        ${track ? trackForm(trackMsg) : ''}
        <div class="ct-tw"><table class="ct-t"><thead><tr><th>Token</th><th title="Entry price per token (USD)">Entry</th><th title="Last price (DexScreener)">Now</th><th title="Price ÷ entry">×</th><th title="Unrealised P/L of the price vs entry (estimate)">P/L</th><th title="Percent of the original size still held">Left</th><th title="Pool liquidity now / peak since entry">Liquidity</th><th>Rules</th><th></th></tr></thead><tbody>
        ${st.positions.map((p) => posRow(p, editing === p.id ? err : '')).join('') || '<tr><td colspan="9" class="ct-mut">No positions yet. Buys made in Trade appear here with the default rules; you can also track a holding you already have.</td></tr>'}
        </tbody></table></div></div>`;
  };
  const posRow = (p: R.Position, e: string) => {
    const s = lastSnap.get(p.id);
    const m = s ? R.multOf(p, s.priceUsd) : undefined;
    const pl = s ? R.pnlPct(p, s.priceUsd) : undefined;
    return `<tr class="${p.status === 'closed' ? 'ct-closed' : ''}"><td><b>${esc(p.symbol)}</b> <small>${esc(chainLabel(p.chainId))}</small><br><small class="ct-mut" title="${esc(p.owner)}">wallet ${esc(short(p.owner))}${p.origin === 'manual' ? ' · tracked' : ''}</small></td>
      <td>${R.fmtUsdPx(p.entryUsd)}</td><td>${s ? R.fmtUsdPx(s.priceUsd) : '…'}</td><td>${m === undefined ? '—' : `${m.toFixed(2)}×`}</td>
      <td class="${(pl ?? 0) >= 0 ? 'ct-ok' : 'ct-bad'}">${pl === undefined ? '—' : `${pl >= 0 ? '+' : ''}${pl.toFixed(1)} %`}</td><td>${R.remainingPct(p).toFixed(0)} %</td>
      <td>${s ? usd(s.liquidityUsd) : '…'}<br><small class="ct-mut">peak ${usd(p.highLiqUsd)}</small></td>
      <td class="ct-rsum">${esc(rulesSummary(p.rules))}${p.done.length ? `<br><small class="ct-mut">done: ${esc(p.done.join(', '))}</small>` : ''}${editing === p.id ? `${ruleEditor(p.rules, p.id)}<div class="ct-row"><button class="ct-mini" data-rsave="${p.id}">Save</button>${e ? `<span class="ct-bad">${esc(e)}</span>` : ''}</div>` : ''}</td>
      <td class="ct-acts">${p.status === 'open' ? `<button class="ct-mini" data-edit="${p.id}">${editing === p.id ? 'Close' : 'Edit'}</button><button class="ct-mini" data-sellnow="${p.id}" title="Open Trade on this token to sell manually">Sell…</button>${p.done.length ? `<button class="ct-mini" data-rearm="${p.id}" title="Clear handled rules so they can trigger again">Re-arm</button>` : ''}<button class="ct-mini" data-stop="${p.id}" title="Stop tracking (does not sell)">Stop</button>` : '<span class="ct-mut">closed</span>'}</td></tr>`;
  };
  const trackForm = (msg: string) => `<div class="ct-bar ct-wrap">
    <select data-t="chain">${Object.values(S.TRADE_CHAINS).map((c) => `<option value="${c.id}">${esc(c.label)}</option>`).join('')}</select>
    <input data-t="addr" placeholder="Token address" spellcheck="false" autocomplete="off" class="ct-addr">
    <input data-t="owner" placeholder="Your PUBLIC wallet address (empty = connected wallet)" spellcheck="false" autocomplete="off" class="ct-addr" title="Public address only — never a private key or seed phrase">
    <label class="ct-lab" title="Your entry price per token in USD (empty = the price now)">Entry $ <input data-t="entry" type="number" step="any"></label>
    <button class="ct-go" data-track-add>Add (reads balance)</button>${msg ? `<span class="ct-status">${esc(msg)}</span>` : ''}</div>`;
  const addTracked = async () => {
    const v = (k: string) => (root.querySelector<HTMLInputElement>(`[data-t="${k}"]`)?.value ?? '').trim();
    const chainId = v('chain');
    const address = v('addr');
    try {
      trackMsg = 'Reading token and balance…';
      draw();
      let owner = v('owner');
      if (!owner) owner = S.tradeChain(chainId)?.kind === 'sol' ? sess.sol?.address ?? '' : sess.evm?.address ?? '';
      if (!owner) throw new Error('Enter your public wallet address or connect the wallet');
      const okAddr = (a: string) => (chainId === 'solana' ? isSolanaAddress(a) : isEvmAddress(a));
      if (!okAddr(address) || !okAddr(owner)) throw new Error('Invalid token or wallet address for this chain');
      const [pair, decimals, bal] = await Promise.all([bestPair(chainId, address), S.tokenDecimals(chainId, address), S.tokenBalance(chainId, address, owner)]);
      if (bal <= 0n) throw new Error('That wallet holds none of this token');
      const entry = Number(v('entry')) || pair.priceUsd;
      const tokens = S.fromUnits(bal, decimals);
      st.positions.unshift({ id: `${Date.now().toString(36)}m`, chainId, address, symbol: pair.symbol, pairAddress: pair.pairAddress, owner, decimals, qtyRaw: bal.toString(), soldRaw: '0', entryUsd: entry, costUsd: entry * tokens, openedAt: Date.now(), highUsd: Math.max(entry, pair.priceUsd), highLiqUsd: pair.liquidityUsd, rules: R.cloneRules(st.defaults), done: [], status: 'open', origin: 'manual' });
      track = false;
      trackMsg = '';
      save();
      void tick();
    } catch (e) {
      trackMsg = errText(e);
      draw();
    }
  };
  const rulesOf = (id: string) => (id === 'def' ? st.defaults : st.positions.find((p) => p.id === id)?.rules);
  const setRules = (id: string, r: R.RuleSet) => {
    if (id === 'def') st.defaults = r;
    else {
      const p = st.positions.find((x) => x.id === id);
      if (p) p.rules = r;
    }
  };
  root.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button');
    if (!t) return;
    const d = t.dataset;
    if (d.ap) return void approve(d.ap);
    if (d.dismiss) return dismiss(d.dismiss);
    if (t.hasAttribute('data-tick')) return void tick();
    if (t.hasAttribute('data-track')) return ((track = !track), (trackMsg = ''), draw());
    if (t.hasAttribute('data-track-add')) return void addTracked();
    if (d.edit) return ((editing = editing === d.edit ? '' : d.edit), (err = ''), draw());
    if (d.radd) {
      const r = rulesOf(d.radd);
      if (!r) return;
      const cur = readRules(root, d.radd, r);
      const last = cur.tp.at(-1);
      cur.tp.push({ mult: last ? +(last.mult + 1).toFixed(2) : 2, pct: 25 });
      setRules(d.radd, cur);
      return draw();
    }
    if (d.rdel) {
      const [id, i] = d.rdel.split(':');
      const r = rulesOf(id);
      if (!r) return;
      const cur = readRules(root, id, r);
      cur.tp.splice(Number(i), 1);
      setRules(id, cur);
      return draw();
    }
    if (d.rsave) {
      const r = rulesOf(d.rsave);
      if (!r) return;
      const cur = readRules(root, d.rsave, r);
      const errs = R.validateRules(cur);
      err = errs.join(' · ');
      if (!errs.length) {
        setRules(d.rsave, cur);
        if (d.rsave !== 'def') editing = '';
        save();
      } else draw();
      return;
    }
    if (d.rearm) {
      const p = st.positions.find((x) => x.id === d.rearm);
      if (p) p.done = [];
      for (const k of [...firedMem]) if (k.startsWith(`${d.rearm}:`)) firedMem.delete(k);
      return save();
    }
    if (d.stop) {
      const p = st.positions.find((x) => x.id === d.stop);
      if (p && confirm(`Stop tracking ${p.symbol}? Nothing is sold; rules stop watching it.`)) {
        p.status = 'closed';
        save();
      }
      return;
    }
    if (d.sellnow) {
      const p = st.positions.find((x) => x.id === d.sellnow);
      if (p) openTrade({ chainId: p.chainId, address: p.address, side: 'sell' });
    }
  });
  root.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.hasAttribute('data-arm')) {
      if (t.checked) {
        const ok = confirm('Arm REAL trading?\n\n• Buys and sells use real funds from your wallet.\n• You sign every transaction in the wallet; TradeMax never signs and never auto-sells.\n• Meme coins can lose everything in minutes; quotes and safety checks are estimates.\n• Your limits are enforced before every trade.\n\nNot financial advice.');
        if (!ok) return void (t.checked = false);
        st.armed = true;
        st.armedAt = Date.now();
      } else st.armed = false;
      return save();
    }
    if (t.dataset.lim) {
      const k = t.dataset.lim as keyof R.Limits;
      const v = Number(t.value);
      if (Number.isFinite(v) && v >= 0) (st.limits as unknown as Record<string, number>)[k] = k === 'maxSlippagePct' ? Math.min(50, v) : v;
      return save();
    }
    if (t.dataset.chain) {
      const set = new Set(st.limits.chains);
      if (t.checked) set.add(t.dataset.chain);
      else set.delete(t.dataset.chain);
      st.limits.chains = [...set];
      return save();
    }
    if (t.hasAttribute('data-notify')) return ((st.notify = t.checked), save());
    if (t.hasAttribute('data-poll')) {
      st.pollSec = Math.max(15, Math.min(300, Number(t.value) || 30));
      save();
      return startEngine();
    }
  });
  root.addEventListener('focusout', () => setTimeout(() => !root.contains(document.activeElement) && draw(), 0));
  draw();
  views.add(draw);
  return () => views.delete(draw);
}

// ── Trade log window ────────────────────────────────────────────────────────

function buildLog(body: HTMLElement): () => void {
  body.innerHTML = '<div class="ct-root"></div>';
  const root = body.firstElementChild as HTMLElement;
  const draw = () => {
    const fees = st.log.reduce((a, l) => a + (l.feeUsd ?? 0), 0);
    root.innerHTML = `<div class="ct-bar"><b>${st.log.length}</b> real transactions · network fees ≈ ${usd(fees)} <span class="ct-mut">(USD at the time, estimate)</span><span style="flex:1"></span><button class="ct-mini" data-csv ${st.log.length ? '' : 'disabled'}>Export CSV</button></div>
      <div class="ct-tw"><table class="ct-t"><thead><tr><th>Time</th><th>Chain</th><th>Side</th><th>Token</th><th title="Sent to the swap">In</th><th title="Received (from the receipt when confirmed; quote otherwise)">Out</th><th title="USD value at the time (estimate)">USD</th><th title="Network fee paid">Fee</th><th title="Price impact at quote time">Impact</th><th>Rule</th><th>Status</th><th>Tx</th></tr></thead><tbody>
      ${st.log.map((l) => `<tr><td>${esc(time(l.at))}</td><td>${esc(chainLabel(l.chainId))}</td><td class="${l.side === 'buy' ? 'ct-ok' : l.side === 'sell' ? 'ct-bad' : 'ct-mut'}">${esc(l.side)}</td><td title="${esc(l.address)}">${esc(l.symbol)}</td><td>${esc(l.inText)}</td><td>${esc(l.outText)}</td><td>${usd(l.usd)}</td><td>${esc(l.feeText ?? '—')}${l.feeUsd !== undefined ? `<br><small class="ct-mut">${usd(l.feeUsd)}</small>` : ''}</td><td>${l.impactPct === undefined ? '—' : `${l.impactPct.toFixed(2)} %`}</td><td>${esc(l.rule ?? 'manual')}</td><td class="${l.status === 'confirmed' ? 'ct-ok' : l.status === 'failed' ? 'ct-bad' : 'ct-warnc'}">${esc(l.status)}</td><td>${l.tx ? `<a href="${esc(S.txUrl(l.chainId, l.tx))}" target="_blank" rel="noopener noreferrer" title="${esc(l.tx)}">${esc(short(l.tx))} ↗</a>` : '—'}</td></tr>`).join('') || '<tr><td colspan="12" class="ct-mut">No real trades yet.</td></tr>'}
      </tbody></table></div>`;
  };
  root.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button,a');
    if (!t) return;
    if (t.tagName === 'A') {
      const d = (globalThis as { trademaxDesktop?: { openExternal?(u: string): Promise<boolean> } }).trademaxDesktop;
      if (d?.openExternal && RT() === 'desktop') {
        e.preventDefault();
        void d.openExternal((t as HTMLAnchorElement).href);
      }
      return;
    }
    if (t.hasAttribute('data-csv')) {
      const blob = new Blob([R.csvOf(st.log, S.txUrl)], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `trademax-coin-trades-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
  });
  draw();
  views.add(draw);
  return () => views.delete(draw);
}

// ── Recover funds: approve-and-send an UNSIGNED call from the Forensics tool ─
// Forensics (coinForensicsMount) dispatches 'trademax:coin-recover' {chainId,to,data,value,label}. We open a minimal
// panel showing the label, target and value, require the user's wallet on that chain, and send the EXACT call via the
// wallet layer. The user approves in their own wallet; TradeMax never modifies the call and never signs automatically.

interface RecoverReq {
  chainId: string;
  to: string;
  data: string;
  value: string;
  label: string;
}
let pendingRecover: RecoverReq | undefined;
const recoverViews = new Set<() => void>();

/** Connects an EVM wallet and switches it to `chainId`'s network (recovery calls are EVM-only). Returns the address. */
async function ensureEvmOn(chainId: string): Promise<string> {
  const evmId = chainOf(chainId).evm;
  if (!evmId) throw new Error('Recovery calls are EVM-only — this chain is not supported here');
  if (RT() === 'desktop') throw new Error('Open the web version in a browser to sign (the desktop app has no wallet extensions)');
  if (RT() === 'worker') throw new Error('The alert engine never signs');
  if (!scanned) await scanWallets();
  if (!sess.evm) {
    if (!evmList[0]) throw new Error('No EVM wallet extension found (MetaMask, Rabby, Coinbase Wallet …). Connect one in Coin → Wallet.');
    await connectEvm(evmList[0]);
  }
  await W.evmEnsureChain(sess.evm!.w, evmId);
  sess.evm!.chainId = evmId;
  return sess.evm!.address;
}

function nativeValueText(chainId: string, value: string): string {
  let v = 0n;
  try {
    v = BigInt(value || '0');
  } catch {
    v = 0n;
  }
  if (v === 0n) return '0 (no native coin is sent)';
  const c = S.tradeChain(chainId);
  return `${amt(S.fromUnits(v, c?.decimals ?? 18))} ${c?.native ?? 'native'}`;
}

function buildRecoverSend(body: HTMLElement): () => void {
  body.innerHTML = '<div class="ct-root"></div>';
  const root = body.firstElementChild as HTMLElement;
  let status = '';
  let txHash = '';
  const draw = () => {
    const rt = RT();
    const req = pendingRecover;
    if (!req) {
      root.innerHTML = '<div class="ct-card"><div class="ct-h">Recovery call</div><div class="ct-mut ct-pad">No recovery call prepared yet. Open Coin → Forensics → Recover funds, find a legitimate path and click “Prepare in wallet”.</div></div>';
      return;
    }
    const evm = sess.evm;
    const evmId = chainOf(req.chainId).evm;
    const onChain = !!evm && evm.chainId === evmId;
    const canSend = rt === 'web' && !busy;
    root.innerHTML = `
      ${rt === 'desktop' ? desktopNotice() : ''}
      <div class="ct-card ct-safe-note">🔒 <b>You approve this in your own wallet.</b> TradeMax sends the exact call below unchanged — it never alters the target, value or calldata, and never signs or sends automatically.</div>
      <div class="ct-card"><div class="ct-h">${esc(req.label)} <small>${esc(chainLabel(req.chainId))}</small></div>
        <div class="ct-grid">
          <span title="The contract this call is sent to">To (contract)</span><b><code title="${esc(req.to)}">${esc(short(req.to))}</code></b>
          <span title="Native coin sent with the call">Value</span><b>${esc(nativeValueText(req.chainId, req.value))}</b>
          <span title="ABI-encoded calldata — sent exactly as prepared by the Recover-funds tool">Calldata</span><b><code title="${esc(req.data)}">${esc(short(req.data))}</code></b>
          <span title="The wallet that will sign">Your wallet</span><b>${evm ? `<code title="${esc(evm.address)}">${esc(short(evm.address))}</code> <small class="${onChain ? 'ct-ok' : 'ct-bad'}">${onChain ? `on ${esc(chainLabel(req.chainId))}` : 'wrong network'}</small>` : '<span class="ct-mut">not connected</span>'}</b>
        </div>
      </div>
      ${status ? `<div class="ct-status">${esc(status)}</div>` : ''}
      ${txHash ? `<div class="ct-status">Sent: <a href="${esc(S.txUrl(req.chainId, txHash))}" target="_blank" rel="noopener noreferrer" title="${esc(txHash)}">${esc(short(txHash))} ↗</a></div>` : ''}
      <div class="ct-row ct-end">
        ${evm && onChain ? '' : `<button class="ct-mini" data-ct-rconnect>${evm ? `Switch to ${esc(chainLabel(req.chainId))}` : 'Connect wallet'}</button>`}
        <button class="ct-sign" data-ct-rsend ${canSend ? '' : 'disabled'} title="${canSend ? 'Opens your wallet to review and sign this exact call' : rt !== 'web' ? 'Open in browser to sign' : 'Please wait'}">Approve &amp; send — sign in wallet</button>
      </div>
      <div class="ct-foot">Only the exact call prepared by the Recover-funds tool is sent. You can also use its “Copy exact call” to sign in your own wallet or a block explorer. Not financial or legal advice.</div>`;
  };
  const send = async () => {
    const req = pendingRecover;
    if (!req || busy) return;
    busy = 'recover';
    status = 'Opening your wallet…';
    draw();
    try {
      const from = await ensureEvmOn(req.chainId);
      status = 'Confirm the call in your wallet…';
      draw();
      txHash = await W.evmSend(sess.evm!.w, { from, to: req.to, data: req.data, value: BigInt(req.value || '0') });
      status = 'Sent — the call is on its way. Check your wallet or the explorer for confirmation.';
    } catch (e) {
      status = errText(e);
    } finally {
      busy = '';
      draw();
    }
  };
  root.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button,a');
    if (!t) return;
    if (t.hasAttribute('data-ct-open-web')) return (e.preventDefault(), openWeb());
    if (t.hasAttribute('data-ct-rconnect')) {
      return void ensureEvmOn(pendingRecover?.chainId ?? '').then(
        () => draw(),
        (er) => ((status = errText(er)), draw()),
      );
    }
    if (t.hasAttribute('data-ct-rsend')) return void send();
  });
  draw();
  recoverViews.add(draw);
  return () => {
    recoverViews.delete(draw);
  };
}

function openRecover(req: RecoverReq): void {
  pendingRecover = req;
  openMini('coin-recover-send');
  for (const d of recoverViews) d();
}

// ── Hot wallet window (unattended auto-sign) ─────────────────────────────────
// The ONLY place TradeMax accepts a private key: it loads the trading-only hot key into the vault (desktop) or this
// session's memory (web) and shows ONLY the derived public address. The "Unattended auto-sign" switch is off by
// default; it needs a loaded key plus real trading armed in Auto rules, and every auto-trade still passes the limits.

/** Loads the vault/session hot keys into the in-memory signers at startup and syncs the unattended switch. */
async function initHotWallet(): Promise<void> {
  try {
    const k = await getHotKey('coinHotEvmKey');
    if (k) st.hotEvmAddress = HW.loadEvmHotKey(k);
  } catch {
    /* no EVM hot key */
  }
  try {
    const k = await getHotKey('coinHotSolKey');
    if (k) st.hotSolAddress = HW.loadSolHotKey(k);
  } catch {
    /* no Solana hot key */
  }
  HW.setUnattended(st.autoSign === 'unattended');
  render();
}

function buildHotWallet(body: HTMLElement): () => void {
  body.innerHTML = '<div class="ct-root"></div>';
  const root = body.firstElementChild as HTMLElement; // deliberately NOT guardInputs: this is the one key field
  let msg = '';
  let testOut = '';
  const loadKey = async (kind: 'evm' | 'sol', value: string) => {
    try {
      if (!value.trim()) throw new Error('Paste the private key first');
      const addr = kind === 'evm' ? HW.loadEvmHotKey(value) : HW.loadSolHotKey(value);
      const stored = await setHotKey(kind === 'evm' ? 'coinHotEvmKey' : 'coinHotSolKey', value);
      if (kind === 'evm') st.hotEvmAddress = addr;
      else st.hotSolAddress = addr;
      msg = `${kind === 'evm' ? 'EVM' : 'Solana'} hot wallet ${short(addr)} loaded (${stored === 'encrypted' ? 'stored encrypted on this machine' : 'in memory for this session only'}).`;
      save();
    } catch (e) {
      msg = errText(e);
      draw();
    }
  };
  const forget = async (kind: 'evm' | 'sol') => {
    HW.forgetHotKeys(kind);
    await clearHotKey(kind === 'evm' ? 'coinHotEvmKey' : 'coinHotSolKey');
    if (kind === 'evm') st.hotEvmAddress = undefined;
    else st.hotSolAddress = undefined;
    if (!HW.hotEvm() && !HW.hotSol()) {
      st.autoSign = 'approve';
      HW.setUnattended(false);
    }
    msg = `${kind === 'evm' ? 'EVM' : 'Solana'} hot key forgotten.`;
    save();
  };
  const testSign = () => {
    const out: string[] = [];
    const evm = HW.hotEvm();
    if (evm) {
      const s = evm.signTx({ chainId: 1n, nonce: 0n, maxPriorityFeePerGas: 1_000_000_000n, maxFeePerGas: 20_000_000_000n, gasLimit: 21_000n, to: evm.address, value: 0n, data: '0x', accessList: [] });
      out.push(`EVM ${short(evm.address)} signed a sample tx (hash ${short(s.hash)}) — NOT broadcast.`);
    }
    const sol = HW.hotSol();
    if (sol) out.push(`Solana ${short(sol.address)} — key verified, ready to sign. NOT broadcast.`);
    testOut = out.length ? out.join('  ·  ') : 'Load a key first.';
    draw();
  };
  function draw(): void {
    if (root.contains(document.activeElement) && (document.activeElement as HTMLElement).tagName === 'INPUT') return;
    // Only a key held in memory counts as loaded: the browser build forgets it on a refresh, the address stays saved.
    const evmAddr = HW.hotAddress('evm');
    const solAddr = HW.hotAddress('sol');
    const gone = (a: string | undefined) => (a ? `<div class="ct-mut">The key of ${esc(short(a))} is not loaded any more (keys are not kept over a refresh here): load it again, or exits only ask for your approval.</div>` : '');
    const on = st.autoSign === 'unattended';
    root.innerHTML = `
      <div class="ct-card ct-arm ${on ? 'armed' : ''}">
        <div class="ct-h">🔥 Hot wallet — unattended auto-sign <small>path B: TradeMax signs for you</small></div>
        <div class="ct-warn"><b>High risk — opt-in.</b> This loads a private key so the engine can buy and sell with no wallet popup. Funds can be lost or stolen. Use a THROWAWAY wallet with only what you can afford to lose; keep the rest elsewhere. Every auto-trade still passes your limits. Not financial advice.</div>
        <div class="ct-mut">${hasSecretVault() ? '🔒 OS-encrypted vault: the key is stored encrypted on this machine and never leaves it.' : 'No encrypted vault in this browser build: the key is held in memory for this session only, is never written to disk and is never mirrored to the server. Re-load it after a refresh.'}</div>
      </div>
      <div class="ct-card"><div class="ct-h">EVM hot key <small>${esc(EVM_LABELS())}</small></div>
        ${evmAddr ? `<div class="ct-row"><span class="ct-ok">● loaded</span> <code title="${esc(evmAddr)}">${esc(short(evmAddr))}</code> <button class="ct-mini" data-hw-forget="evm">Forget key</button></div>` : `<div class="ct-row"><input type="password" data-hw-k="evm" class="ct-addr" placeholder="EVM private key (0x + 64 hex) — trading-only wallet" autocomplete="off" spellcheck="false"><button class="ct-go" data-hw-load="evm">Load</button></div>${gone(st.hotEvmAddress)}`}
      </div>
      <div class="ct-card"><div class="ct-h">Solana hot key</div>
        ${solAddr ? `<div class="ct-row"><span class="ct-ok">● loaded</span> <code title="${esc(solAddr)}">${esc(short(solAddr))}</code> <button class="ct-mini" data-hw-forget="sol">Forget key</button></div>` : `<div class="ct-row"><input type="password" data-hw-k="sol" class="ct-addr" placeholder="Solana secret key (base58 or 64-byte [..] array) — trading-only wallet" autocomplete="off" spellcheck="false"><button class="ct-go" data-hw-load="sol">Load</button></div>${gone(st.hotSolAddress)}`}
      </div>
      <div class="ct-card ${on ? 'ct-arm armed' : 'ct-arm'}">
        <label class="ct-switch" title="Off by default. When on (and a key is loaded and real trading is armed), the engine signs auto-entry buys and rule-triggered exits automatically."><input type="checkbox" data-hw-arm ${on ? 'checked' : ''}><span></span> Unattended auto-sign ${on ? '<b>ON</b>' : '<b>off</b>'}</label>
        <div class="ct-mut">Active only when a key is loaded AND real trading is armed in <a href="#" data-ct-go="coin-trade-rules">Auto rules</a>.${st.armed ? '' : ' <b class="ct-bad">Real trading is OFF — arm it there too.</b>'}</div>
        <div class="ct-mut">Limits enforced on every auto-trade: per-trade ${usd(st.limits.perTradeUsd)} · daily ${usd(st.limits.dailyUsd)} · slippage ≤ ${st.limits.maxSlippagePct}% · impact ≤ ${st.limits.maxImpactPct}% · tax ≤ ${st.limits.maxTaxPct}% · chains ${esc(st.limits.chains.join(', '))}.</div>
      </div>
      <div class="ct-card"><div class="ct-h">Verify signing <small>no broadcast</small></div>
        <div class="ct-row"><button class="ct-mini" data-hw-test>Test signing (no broadcast)</button></div>
        ${testOut ? `<div class="ct-status">${esc(testOut)}</div>` : ''}
        <div class="ct-mut">Builds and signs a sample transaction locally so you can confirm the key derives the address you expect — before arming. Nothing is ever sent.</div>
      </div>
      ${msg ? `<div class="ct-status">${esc(msg)}</div>` : ''}
      <div class="ct-foot">The hot key is never shown, logged, or sent anywhere. Forget it any time. Not financial advice.</div>`;
  }
  root.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button,a');
    if (!t) return;
    if (t.dataset.ctGo) return (e.preventDefault(), openMini(t.dataset.ctGo));
    if (t.dataset.hwLoad) {
      const inp = root.querySelector<HTMLInputElement>(`[data-hw-k="${t.dataset.hwLoad}"]`);
      const v = inp?.value ?? '';
      if (inp) inp.value = '';
      return void loadKey(t.dataset.hwLoad as 'evm' | 'sol', v);
    }
    if (t.dataset.hwForget) return void forget(t.dataset.hwForget as 'evm' | 'sol');
    if (t.hasAttribute('data-hw-test')) return testSign();
  });
  root.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    if (!t.hasAttribute('data-hw-arm')) return;
    if (t.checked) {
      if (!HW.hotEvm() && !HW.hotSol()) {
        msg = 'Load a hot key first.';
        t.checked = false;
        return draw();
      }
      if (typeof confirm === 'function' && !confirm('Turn ON unattended auto-sign?\n\n• TradeMax will sign buys and sells with the loaded hot key WITHOUT asking.\n• Only a throwaway wallet should ever hold this key — funds can be lost or stolen.\n• Trades still obey your per-trade / daily / slippage / impact / tax / chain limits.\n• Real trading must also be armed in Auto rules.\n\nNot financial advice.')) {
        t.checked = false;
        return;
      }
      st.autoSign = 'unattended';
      HW.setUnattended(true);
    } else {
      st.autoSign = 'approve';
      HW.setUnattended(false);
    }
    save();
  });
  draw();
  views.add(draw);
  return () => views.delete(draw);
}

// ── Mount ───────────────────────────────────────────────────────────────────

const openMini = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
function openTrade(t: { chainId: string; address: string; side?: 'buy' | 'sell' }): void {
  tradeTarget = t;
  openMini('coin-trade');
  document.dispatchEvent(new CustomEvent('trademax:coin-trade-target'));
}

let mounted = false;

/** Registers the Trade windows, the ribbon group "Trade" in the Coin pane and the rule engine. */
export function mountCoinTrade(): void {
  if (mounted) return;
  mounted = true;
  const stEl = document.createElement('style');
  stEl.textContent = CSS;
  document.head.append(stEl);
  const reg = (key: string, title: string, build: (b: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build } }));
  reg('coin-wallet', '👛 Wallet — connect a browser wallet (your key never enters TradeMax)', buildWallet);
  reg('coin-trade', '💱 Trade — real swaps signed in your wallet', buildTrade);
  reg('coin-trade-rules', '🎯 Auto rules — arming, limits, exit rules, approvals', buildRules);
  reg('coin-hot-wallet', '🔥 Hot wallet — unattended auto-sign (opt-in, off by default)', buildHotWallet);
  reg('coin-trade-log', '🧾 Trade log — every real transaction', buildLog);
  reg('coin-recover-send', '🛟 Recovery call — approve and send an unsigned call in your wallet', buildRecoverSend);
  const onRecover = (e: Event) => {
    const d = (e as CustomEvent<{ chainId?: string; to?: string; data?: string; value?: string; label?: string }>).detail;
    if (!d?.chainId || !d.to || !d.data) return;
    openRecover({ chainId: d.chainId, to: d.to, data: d.data, value: String(d.value ?? '0'), label: d.label || 'Recovery call' });
  };
  document.addEventListener('trademax:coin-recover', onRecover);
  window.addEventListener('trademax:coin-recover', onRecover);
  const onTrade = (e: Event) => {
    const d = (e as CustomEvent).detail as { chainId?: string; address?: string; side?: 'buy' | 'sell'; usd?: number; auto?: boolean } | undefined;
    if (!d?.chainId || !d.address) return;
    // Only a request that says auto: true (Auto early entry) may be auto-signed, and only when unattended mode is on
    // with a hot key loaded. Every other sender — the drawer, the Coin chart, any future button — opens the
    // approve-each Trade window, so a person pressing Trade can never cause an unattended buy.
    if (d.auto === true && d.side !== 'sell' && hotCanAuto(d.chainId)) {
      void autoBuy(d.chainId, d.address, Number(d.usd) || st.limits.perTradeUsd);
      return;
    }
    openTrade({ chainId: d.chainId, address: d.address, side: d.side });
  };
  document.addEventListener('trademax:coin-trade', onTrade);
  window.addEventListener('trademax:coin-trade', onTrade);
  // Another tab / device / the server mirror changed the trade state.
  window.addEventListener('trademax:state', (e) => {
    const keys = (e as CustomEvent).detail?.keys as string[] | undefined;
    if (keys?.includes(R.TRADE_KEY)) reload();
  });
  window.addEventListener('storage', (e) => e.key === R.TRADE_KEY && reload());
  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (pane) {
    const ensure = () => {
      if (pane.querySelector('#ctGroup')) return;
      const grp = document.createElement('div');
      grp.className = 'rgroup';
      grp.id = 'ctGroup';
      grp.innerHTML = `<div class="rrow">
        <button class="rbig" data-ctr="coin-wallet" title="Connect MetaMask / Rabby / Coinbase Wallet / Phantom / Solflare. Your key never enters TradeMax"><span>👛</span>Wallet</button>
        <button class="rbig" data-ctr="coin-trade" title="Buy or sell a token: safety guard, limits, quote, then you sign in the wallet"><span>💱</span>Trade</button>
        <button class="rbig" data-ctr="coin-trade-rules" title="Arming switch, limits, take-profit ladder, stop-loss, trailing / time stop, rug guard — triggers ask for your approval"><span>🎯</span>Auto rules</button>
        <button class="rbig" data-ctr="coin-hot-wallet" title="Load a trading-only hot key for unattended auto-sign (opt-in, off by default)"><span>🔥</span>Hot wallet</button>
        <button class="rbig" data-ctr="coin-trade-log" title="Every real transaction with explorer links, amounts and fees"><span>🧾</span>Trade log</button>
      </div><div class="rcap">Trade${st.armed ? ' · armed' : ''}</div>`;
      grp.addEventListener('click', (e) => {
        const b = (e.target as HTMLElement).closest<HTMLElement>('[data-ctr]');
        if (b?.dataset.ctr) openMini(b.dataset.ctr);
      });
      pane.append(grp);
    };
    ensure();
    new MutationObserver(ensure).observe(pane, { childList: true });
    views.add(() => {
      const cap = pane.querySelector('#ctGroup .rcap');
      if (cap) cap.textContent = `Trade${st.armed ? ' · armed' : ''}`;
    });
  }
  void initHotWallet();
  startEngine();
  renderPrompt();
}

const CSS = `
.ct-root{display:flex;flex-direction:column;gap:7px;height:100%;min-height:0;overflow:auto;font:12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:7px;box-sizing:border-box}
.ct-card{border-radius:11px;background:linear-gradient(135deg,rgba(255,255,255,.055),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.09);padding:8px 10px;display:flex;flex-direction:column;gap:5px;backdrop-filter:blur(10px)}
.ct-h{font-weight:650;font-size:12.5px;display:flex;gap:8px;align-items:center}.ct-h small{opacity:.6;font-weight:400}
.ct-bar{display:flex;gap:7px;align-items:center;padding:6px 8px;border-radius:10px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.07)}
.ct-wrap{flex-wrap:wrap}
.ct-row{display:flex;gap:7px;align-items:center;flex-wrap:wrap}.ct-end{justify-content:flex-end}
.ct-root input,.ct-root select,.ct-prompt input{background:rgba(0,0,0,.28);color:inherit;border:1px solid rgba(255,255,255,.13);border-radius:7px;padding:4px 7px;font:inherit}
.ct-root input[type=number]{width:64px}
.ct-addr{flex:1;min-width:220px;font-family:ui-monospace,Consolas,monospace!important}
.ct-lab{display:inline-flex;gap:5px;align-items:center;opacity:.92}
.ct-chk{display:inline-flex;gap:4px;align-items:center}
.ct-seg{display:inline-flex;border:1px solid rgba(255,255,255,.13);border-radius:8px;overflow:hidden}
.ct-seg button{background:transparent;border:0;color:inherit;padding:5px 14px;cursor:pointer;font:inherit;font-weight:600;opacity:.7}
.ct-seg button.on{background:rgba(38,166,154,.3);opacity:1}.ct-seg button.on.sell{background:rgba(239,83,80,.3)}
.ct-go{background:linear-gradient(135deg,#26a69a,#00897b);border:0;color:#fff;border-radius:8px;padding:5px 14px;font-weight:600;cursor:pointer}
.ct-go:disabled,.ct-sign:disabled{opacity:.4;cursor:not-allowed}
.ct-sign{background:linear-gradient(135deg,#26a69a,#00796b);border:0;color:#fff;border-radius:9px;padding:7px 18px;font-weight:700;cursor:pointer;box-shadow:0 4px 14px rgba(38,166,154,.25)}
.ct-sign.sell{background:linear-gradient(135deg,#ef5350,#c62828);box-shadow:0 4px 14px rgba(239,83,80,.25)}
.ct-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.13);color:inherit;border-radius:6px;padding:2px 8px;cursor:pointer;font:inherit;display:inline-flex;gap:4px;align-items:center}
.ct-mini:disabled{opacity:.4}
.ct-x{background:none;border:0;color:#ef5350;cursor:pointer;font-size:13px;padding:0 2px}
.ct-warn{font-size:11.5px;color:#ffcc80;background:rgba(255,183,77,.09);border:1px solid rgba(255,183,77,.25);border-radius:9px;padding:6px 9px}
.ct-warn a,.ct-root a{color:#80cbc4}
.ct-safe-note{font-size:11.5px;border-color:rgba(38,166,154,.3)}
.ct-status{font-size:11.5px;color:#90caf9;background:rgba(66,165,245,.08);border:1px solid rgba(66,165,245,.2);border-radius:8px;padding:4px 8px}
.ct-mut{opacity:.62}.ct-pad{padding:8px}.ct-ok{color:#4db6ac}.ct-bad{color:#ef5350}.ct-warnc{color:#ffb300}
.ct-grid{display:grid;grid-template-columns:auto 1fr;gap:3px 14px}.ct-grid span{opacity:.65;cursor:help}.ct-grid b small{opacity:.6;font-weight:400}
.ct-checks{display:flex;gap:10px;flex-wrap:wrap;font-size:11.5px}
.ct-block{margin:0;padding:4px 8px 4px 22px;color:#ef9a9a;background:rgba(239,83,80,.07);border-radius:8px;font-size:11.5px}
.ct-warnline{color:#ffcc80;font-size:11.5px}
.ct-foot{font-size:10.5px;opacity:.5;text-align:right}
.ct-arm{border-color:rgba(255,255,255,.12)}.ct-arm.armed{border-color:rgba(239,83,80,.55);background:linear-gradient(135deg,rgba(239,83,80,.13),rgba(239,83,80,.03))}
.ct-switch{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}.ct-switch input{display:none}
.ct-switch span{width:34px;height:18px;border-radius:9px;background:rgba(255,255,255,.18);position:relative;transition:.2s}
.ct-switch span::after{content:'';position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:.2s}
.ct-switch input:checked+span{background:#ef5350}.ct-switch input:checked+span::after{left:18px}
.ct-chains{display:inline-flex;gap:8px;flex-wrap:wrap}
.ct-rules{display:flex;flex-direction:column;gap:4px}.ct-rl{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.ct-rl input[type=number]{width:52px}.ct-step{display:inline-flex;gap:3px;align-items:center;padding:1px 4px;border-radius:7px;background:rgba(255,255,255,.04)}
.ct-tw{overflow:auto;border-radius:9px;border:1px solid rgba(255,255,255,.07);background:rgba(0,0,0,.12)}
.ct-t{width:100%;border-collapse:collapse;white-space:nowrap}
.ct-t th{position:sticky;top:0;background:rgba(22,26,32,.96);text-align:left;padding:5px 6px;font-weight:600;font-size:11px;cursor:help;border-bottom:1px solid rgba(255,255,255,.1)}
.ct-t td{padding:4px 6px;border-bottom:1px solid rgba(255,255,255,.045);vertical-align:top}
.ct-rsum{white-space:normal;min-width:180px}.ct-acts{display:flex;gap:3px;flex-wrap:wrap}
.ct-closed{opacity:.45}
.ct-pend{border-color:rgba(255,183,77,.4)}
.ct-prompt{position:fixed;right:16px;bottom:16px;z-index:99999;width:min(430px,calc(100vw - 32px));display:flex;flex-direction:column;gap:7px;padding:10px 12px;border-radius:14px;font:12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:#eee;background:linear-gradient(135deg,rgba(40,24,24,.94),rgba(22,26,32,.95));border:1px solid rgba(239,83,80,.55);box-shadow:0 12px 40px rgba(0,0,0,.5),0 0 0 3px rgba(239,83,80,.12);backdrop-filter:blur(14px);animation:ctPulse 2.4s ease-in-out infinite}
.ct-prompt-h{font-weight:700;font-size:13px}.ct-prompt-h small{display:block;font-weight:400;opacity:.6;font-size:10.5px}
.ct-prompt-i{display:flex;flex-direction:column;gap:4px;padding:7px 8px;border-radius:10px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08)}
.ct-prompt-i.hot{border-color:rgba(239,83,80,.5)}
.ct-prompt .ct-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.13);color:inherit;border-radius:6px;padding:3px 9px;cursor:pointer}
@keyframes ctPulse{0%,100%{box-shadow:0 12px 40px rgba(0,0,0,.5),0 0 0 3px rgba(239,83,80,.12)}50%{box-shadow:0 12px 40px rgba(0,0,0,.5),0 0 0 6px rgba(239,83,80,.22)}}
`;
