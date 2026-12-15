/**
 * Coin tab → "Paper" ribbon group:
 *  - Paper wallet window: virtual USD balance (default $10,000, resettable), paper buys / sells at live DexScreener
 *    prices with estimated price impact, LP fee and the taxes measured by the sell test; positions with average entry,
 *    live and realized P/L, per-position auto-rules (take-profit, stop-loss, trailing, time stop) and trade history.
 *  - Sell test window: paste a token address → can it be bought AND sold? (src/coin/sellTest.ts), plus the monitor
 *    that re-tests paper positions, the watchlist and pinned tokens every N minutes and alerts on changes.
 * Paper only: nothing here signs, broadcasts or connects a wallet. Not financial advice.
 * Storage: `trademax.coin.paper.v1` (wallet), `trademax.coin.selltest.v1` (reports / alerts / interval),
 * `trademax.coin.selltest.pins.v1` (pinned tokens). Reads the Coin watchlist `trademax.coin.watch.v1`.
 *
 * Usage (main.ts): mountCoinPaper();  — dispatches 'trademax:coin-open' {chainId,address} to open the main drawer.
 */
import { dexSearch, dexTokens } from '../coin/api';
import { CHAINS, chainOf, isEvmAddress, isSolanaAddress } from '../coin/chains';
import { bestPairs, type TokenPair } from '../coin/parsers';
import { avgEntry, buy, DEFAULT_START, emitCoinTrade, paperTradeDetail, exitValue, loadWallet, mark, newWallet, posKey, resetWallet, ruleHit, sell, setRules, summary, valueOf, type Costs, type Position, type Rules, type Wallet } from '../coin/paperWallet';
import { EVM, SellMonitor, tokenKey, type MonitorStore, type SellReport, type Verdict } from '../coin/sellTest';

const WKEY = 'trademax.coin.paper.v1';
const MKEY = 'trademax.coin.selltest.v1';
const PKEY = 'trademax.coin.selltest.pins.v1';
const WATCH = 'trademax.coin.watch.v1';

const lsGet = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const lsSet = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* full / private mode */
  }
};

// ── State ───────────────────────────────────────────────────────────────────

// Other modules write this wallet too (Auto entry, the Auto pipeline). The JSON this window last read or wrote is
// kept so every action first picks up their changes (fresh) instead of saving a stale copy over them.
let lastJson = lsGet(WKEY);
let wallet: Wallet = loadWallet(lastJson);
const bus = new EventTarget();
const emit = (type: string, detail?: unknown) => bus.dispatchEvent(new CustomEvent(type, { detail }));
const saveWallet = () => {
  lastJson = JSON.stringify(wallet);
  lsSet(WKEY, lastJson);
  emit('wallet');
};
/** Reloads the wallet if another module (or tab) changed it since this window last read / wrote it. */
const fresh = (quiet = false): void => {
  const raw = lsGet(WKEY);
  if (raw === lastJson) return;
  lastJson = raw;
  wallet = loadWallet(raw);
  if (!quiet) emit('wallet');
};
if (typeof window !== 'undefined') window.addEventListener('storage', (e) => e.key === WKEY && fresh());

interface Tok {
  chainId: string;
  address: string;
  symbol?: string;
}
let pins: Tok[] = (() => {
  try {
    const v = JSON.parse(lsGet(PKEY) ?? '[]') as Tok[];
    return Array.isArray(v) ? v.filter((x) => x && typeof x.chainId === 'string' && typeof x.address === 'string') : [];
  } catch {
    return [];
  }
})();
const savePins = () => lsSet(PKEY, JSON.stringify(pins));
const watchlist = (): Tok[] => {
  try {
    const v = JSON.parse(lsGet(WATCH) ?? '[]') as Tok[];
    return Array.isArray(v) ? v.filter((x) => x && typeof x.chainId === 'string' && typeof x.address === 'string') : [];
  } catch {
    return [];
  }
};

/** Every token the monitor keeps re-testing: paper positions, pinned tokens and (optionally) the watchlist. */
function tracked(): Array<Tok & { why: string }> {
  const m = new Map<string, Tok & { why: string }>();
  const put = (t: Tok, why: string) => {
    const k = tokenKey(t.chainId, t.address);
    const o = m.get(k);
    m.set(k, o ? { ...o, why: o.why.includes(why) ? o.why : `${o.why} · ${why}` } : { ...t, why });
  };
  for (const p of Object.values(wallet.positions)) put({ chainId: p.chainId, address: p.address, symbol: p.symbol }, 'paper');
  for (const p of pins) put(p, 'pinned');
  if (monitor.store.includeWatchlist) for (const w of watchlist()) put(w, 'watchlist');
  return [...m.values()];
}

const monitor = new SellMonitor(
  () => {
    try {
      return JSON.parse(lsGet(MKEY) ?? 'null') as MonitorStore | undefined;
    } catch {
      return undefined;
    }
  },
  (s) => {
    // keep storage small: only reports of tokens still tracked or tested in the last day
    const keep = new Set(tracked().map((t) => tokenKey(t.chainId, t.address)));
    for (const [k, r] of Object.entries(s.reports)) if (!keep.has(k) && Date.now() - r.at > 86_400_000) delete s.reports[k];
    lsSet(MKEY, JSON.stringify(s));
  },
  () => tracked(),
);
monitor.addEventListener('change', () => emit('monitor'));
monitor.addEventListener('alert', (e) => {
  const a = (e as CustomEvent).detail as { chainId: string; address: string; symbol?: string; changes: string[] };
  toast(`⚠ ${a.symbol ?? short(a.address)} (${chainOf(a.chainId).label}): ${a.changes.join(' · ')}`);
  document.dispatchEvent(new CustomEvent('trademax:coin-alert', { detail: a }));
});

const reportOf = (chainId: string, address: string): SellReport | undefined => monitor.report(chainId, address);
const lpFee = (chainId: string) => EVM[chainId]?.lpFee ?? (chainId === 'solana' ? 0.25 : 0.3);
function costs(chainId: string, address: string, side: 'buy' | 'sell'): Costs {
  const r = reportOf(chainId, address);
  return { feePct: lpFee(chainId), taxPct: (side === 'buy' ? r?.buyTax : (r?.sellTax ?? 0) + (r?.transferTax && chainId === 'solana' ? r.transferTax : 0)) ?? 0, cannotSell: side === 'sell' && r?.canSell === false };
}

// ── Formatting ──────────────────────────────────────────────────────────────

const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);
const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const usd = (n: number, d = 2) => (Number.isFinite(n) ? `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}` : '—');
const px = (n: number) => {
  if (!(n > 0)) return '—';
  if (n >= 1) return `$${n.toLocaleString(undefined, { maximumFractionDigits: 4 })}`;
  const z = Math.floor(-Math.log10(n));
  return `$${n.toFixed(Math.min(z + 4, 14))}`;
};
const qtyFmt = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(2)}K` : n.toPrecision(4));
const signCls = (n: number) => (n > 0 ? 'cp-up' : n < 0 ? 'cp-dn' : 'cp-mut');
const pct = (n: number | undefined, d = 2) => (n === undefined || !Number.isFinite(n) ? '—' : Math.abs(n) < 0.5 * 10 ** -d ? `${(0).toFixed(d)}%` : `${n > 0 ? '+' : '−'}${Math.abs(n).toFixed(d)}%`);
const ago = (t: number) => {
  const s = Math.max(0, (Date.now() - t) / 1000);
  return s < 60 ? `${s.toFixed(0)}s ago` : s < 3600 ? `${(s / 60).toFixed(0)}m ago` : s < 86400 ? `${(s / 3600).toFixed(1)}h ago` : `${(s / 86400).toFixed(1)}d ago`;
};
const hhmm = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function chip(chainId: string, address: string): string {
  const r = reportOf(chainId, address);
  const running = monitor.isRunning(chainId, address);
  const k = esc(tokenKey(chainId, address));
  if (!r) return `<button class="cp-chip cp-none" data-st="${k}" title="Not tested yet${running ? ' (running…)' : ''}. Click for the sell test.">${running ? '<i class="cp-spin"></i>' : ''}untested</button>`;
  const why = r.reasons.filter((x) => x.level === 'fail' || x.level === 'warn').map((x) => `${x.level.toUpperCase()}: ${x.text} [${x.source}]`).slice(0, 6).join('\n');
  return `<button class="cp-chip cp-${r.verdict.toLowerCase()}" data-st="${k}" title="${esc(`Sell test ${r.verdict} · ${ago(r.at)}\n${why || 'No warnings.'}\nClick for the full report.`)}">${running ? '<i class="cp-spin"></i>' : ''}${r.verdict}</button>`;
}

// ── Toasts ──────────────────────────────────────────────────────────────────

function toast(msg: string) {
  let host = document.querySelector<HTMLElement>('.cp-toasts');
  if (!host) {
    host = document.createElement('div');
    host.className = 'cp-toasts';
    document.body.append(host);
  }
  const t = document.createElement('div');
  t.className = 'cp-toast';
  t.textContent = msg;
  t.title = 'Click to dismiss';
  t.addEventListener('click', () => t.remove());
  host.append(t);
  setTimeout(() => t.remove(), 12_000);
}

// ── Live prices + auto-rules (runs while the app is open) ───────────────────

let priceTimer: ReturnType<typeof setInterval> | undefined;
let lastPriceAt = 0;
async function refreshPrices(): Promise<void> {
  const ps = Object.values(wallet.positions);
  if (!ps.length) return;
  const pairs = bestPairs(await dexTokens(ps.map((p) => ({ chainId: p.chainId, address: p.address }))));
  fresh(true); // the await above can span another module's paper fill
  const by = new Map(pairs.map((p) => [posKey(p.chainId, p.address), p]));
  let changed = false;
  const positions = { ...wallet.positions };
  for (const [k, p] of Object.entries(positions)) {
    const q = by.get(k);
    if (q && q.priceUsd > 0) {
      positions[k] = mark(p, { price: q.priceUsd, liquidityUsd: q.liquidityUsd });
      changed = true;
    }
  }
  if (!changed) return;
  wallet = { ...wallet, positions };
  lastPriceAt = Date.now();
  // auto-rules
  for (const [k, p] of Object.entries(wallet.positions)) {
    const hit = ruleHit(p);
    if (!hit) continue;
    const r = sell(wallet, k, 1, { price: p.lastPrice, liquidityUsd: p.lastLiq }, costs(p.chainId, p.address, 'sell'), Date.now(), `Auto: ${hit}`);
    if (r.ok) {
      wallet = r.wallet;
      emitCoinTrade(paperTradeDetail(r.trade, p.pairAddress));
      toast(`Paper auto-sell ${p.symbol}: ${hit} → ${usd(r.trade.usd)} (P/L ${usd(r.trade.pnl ?? 0)})`);
    }
  }
  saveWallet();
}
const startPrices = () => {
  if (priceTimer) return;
  priceTimer = setInterval(() => void refreshPrices().catch(() => undefined), 20_000);
  void refreshPrices().catch(() => undefined);
};

// ── Token lookup ────────────────────────────────────────────────────────────

async function lookup(q: string, chainId = ''): Promise<TokenPair[]> {
  const s = q.trim();
  if (!s) return [];
  let pairs = bestPairs(await dexSearch(s));
  if (chainId) pairs = pairs.filter((p) => p.chainId === chainId);
  const addr = isEvmAddress(s) || isSolanaAddress(s);
  if (addr) pairs = pairs.filter((p) => p.address.toLowerCase() === s.toLowerCase());
  return pairs.sort((a, b) => b.liquidityUsd - a.liquidityUsd).slice(0, 8);
}

/** Resolves the chain of a bare address (DexScreener search; Solana if base58). */
async function chainFor(address: string): Promise<string | undefined> {
  if (isSolanaAddress(address) && !isEvmAddress(address)) return 'solana';
  const p = await lookup(address).catch(() => []);
  return p[0]?.chainId ?? (isEvmAddress(address) ? 'ethereum' : undefined);
}

// ── Paper wallet window ─────────────────────────────────────────────────────

let pendingBuy: TokenPair | undefined;

function buildPaper(body: HTMLElement): () => void {
  let sel: TokenPair | undefined = pendingBuy;
  pendingBuy = undefined;
  let results: TokenPair[] = [];
  let msg = '';
  let confirmFail = false;
  let tab: 'pos' | 'hist' = 'pos';
  body.innerHTML = `<div class="cp-root">
<div class="cp-kpis" data-k="kpis"></div>
<div class="cp-bar">
  <input data-k="q" type="search" placeholder="Token address, name or symbol…" spellcheck="false" title="Paste a contract / mint address or search by name">
  <button class="cp-mini" data-act="find" title="Look up on DexScreener">Find</button>
  <span class="cp-sep"></span>
  <label title="Paper amount in USD">$ <input data-k="amt" type="number" min="1" step="any" value="100" style="width:90px"></label>
  <span class="cp-seg">${[50, 100, 500, 1000].map((v) => `<button data-amt="${v}">$${v}</button>`).join('')}</span>
  <button class="cp-go cp-buy" data-act="buy" title="Paper buy at the live price with estimated impact, LP fee and measured buy tax">Buy (paper)</button>
  <span class="cp-sep"></span>
  <button class="cp-mini" data-act="reset" title="Reset the paper wallet to a starting balance (clears positions and history)">Reset…</button>
</div>
<div data-k="pick"></div>
<div class="cp-msg" data-k="msg"></div>
<div class="cp-tabs"><button data-tab="pos">Positions</button><button data-tab="hist">History</button><span class="cp-mut" data-k="upd"></span></div>
<div class="cp-wrap" data-k="list"></div>
<details class="cp-set"><summary title="Reset your paper trading balance to a chosen starting amount">⚙ Reset paper balance</summary>
  <div class="cp-setrow"><label title="New starting balance in USD (must be positive)">Starting balance $ <input data-k="startAmt" type="number" min="1" step="any" value="${esc(wallet.start || DEFAULT_START)}" style="width:110px"></label><button class="cp-mini" data-act="resetbal" title="Clear positions and history and set the balance to this amount">Reset balance</button></div>
  <div class="cp-mut" style="font-size:11px">Clears your paper positions and trade history and sets the balance. Your paper wallet only — stored on this device, per user.</div>
</details>
<div class="cp-foot">Paper trading only: no wallet, no transactions. Fills are estimates (impact ≈ size ÷ (liquidity ÷ 2), LP fee, measured taxes). Auto-rules run only while the app is open. Not financial advice.</div>
</div>`;
  const $ = <T extends HTMLElement = HTMLElement>(k: string) => body.querySelector<T>(`[data-k="${k}"]`)!;
  const amount = () => Number($<HTMLInputElement>('amt').value);

  const renderKpis = () => {
    fresh(true);
    const s = summary(wallet);
    const k = (label: string, v: string, tip: string, cls = '') => `<div class="cp-kpi" title="${esc(tip)}"><small>${label}</small><b class="${cls}">${v}</b></div>`;
    $('kpis').innerHTML =
      k('Cash', usd(s.cash), 'Unspent paper USD.') +
      k('Positions', usd(s.positionsValue), 'Open positions marked at the live DexScreener price (before exit costs).') +
      k('Equity', usd(s.equity), 'Cash + positions value.') +
      k('Unrealized P/L', usd(s.unrealized), 'Positions value − what you paid for them.', signCls(s.unrealized)) +
      k('Realized P/L', usd(s.realized), 'Profit / loss locked in by paper sells.', signCls(s.realized)) +
      k('Return', pct(s.returnPct), `Equity vs the starting balance of ${usd(wallet.start, 0)}.`, signCls(s.returnPct));
  };

  const renderPick = () => {
    const el = $('pick');
    if (results.length && !sel) {
      el.innerHTML = `<div class="cp-picks">${results.map((p, i) => `<button class="cp-pick" data-pick="${i}" title="${esc(p.address)}"><b>${esc(p.symbol)}</b> <span class="cp-chain">${esc(chainOf(p.chainId).label)}</span> <span class="cp-mut">${esc(p.dexId)} · liq ${usd(p.liquidityUsd, 0)} · ${px(p.priceUsd)}</span></button>`).join('')}</div>`;
      return;
    }
    if (!sel) {
      el.innerHTML = '';
      return;
    }
    const r = reportOf(sel.chainId, sel.address);
    const a = amount();
    const imp = sel.liquidityUsd > 0 ? Math.min(99, (a / (sel.liquidityUsd / 2)) * 100) : 99;
    el.innerHTML = `<div class="cp-sel"><div><b>${esc(sel.symbol)}</b> <span class="cp-mut">${esc(sel.name.slice(0, 28))}</span> <span class="cp-chain">${esc(chainOf(sel.chainId).label)}</span> <code class="cp-mut" title="${esc(sel.address)}">${esc(short(sel.address))}</code></div>
<div class="cp-selst"><span title="Live DexScreener price of the deepest pool">${px(sel.priceUsd)}</span><span title="Pool liquidity (USD). Impact estimate = amount ÷ (liquidity ÷ 2).">liq ${usd(sel.liquidityUsd, 0)}</span><span title="Estimated price impact of a ${usd(a, 0)} paper buy" class="${imp > 5 ? 'cp-warn' : 'cp-mut'}">impact ≈ ${imp.toFixed(2)}%</span><span title="Buy tax measured by the sell test (0 until tested)">buy tax ${r?.buyTax ?? '—'}%</span><span title="Sell tax measured by the sell test">sell tax ${r?.sellTax ?? '—'}%</span>${chip(sel.chainId, sel.address)}<button class="cp-mini" data-act="clearsel" title="Choose another token">✕</button></div></div>`;
  };

  const renderList = () => {
    body.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    $('upd').textContent = lastPriceAt ? ` prices ${ago(lastPriceAt)} · refresh 20 s` : '';
    const el = $('list');
    if (tab === 'hist') {
      el.innerHTML = wallet.history.length
        ? `<table class="cp-t"><thead><tr><th>Time</th><th>Side</th><th>Token</th><th title="Token quantity">Qty</th><th title="DexScreener market price at the time">Market</th><th title="Effective price per token after impact, LP fee and tax">Fill</th><th title="USD paid (buy) or received (sell)">USD</th><th title="Estimated price impact / LP fee / tax applied">Impact · fee · tax</th><th title="Realized profit / loss of the sell vs average cost">P/L</th><th>Note</th></tr></thead><tbody>${wallet.history
            .map((t) => `<tr><td>${hhmm(t.at)}</td><td class="${t.side === 'buy' ? 'cp-up' : 'cp-dn'}">${t.side.toUpperCase()}</td><td><b>${esc(t.symbol)}</b> <span class="cp-chain">${esc(chainOf(t.chainId).label)}</span></td><td>${qtyFmt(t.qty)}</td><td>${px(t.price)}</td><td>${px(t.fillPrice)}</td><td>${usd(t.usd)}</td><td class="cp-mut">${t.impactPct.toFixed(2)}% · ${t.feePct}% · ${t.taxPct}%</td><td class="${signCls(t.pnl ?? 0)}">${t.pnl === undefined ? '' : usd(t.pnl)}</td><td class="cp-mut cp-note">${esc(t.reason ?? '')}</td></tr>`)
            .join('')}</tbody></table>`
        : '<div class="cp-empty">No paper trades yet.</div>';
      return;
    }
    const ps = Object.entries(wallet.positions);
    if (!ps.length) {
      el.innerHTML = '<div class="cp-empty">No open positions. Find a token above and paper-buy it: its sell test runs automatically and repeats while you hold it.</div>';
      return;
    }
    const inp = (k: string, f: keyof Rules, v: number | undefined, tip: string, ph: string) => `<input class="cp-rule" type="number" min="0" step="any" data-rule="${esc(k)}" data-f="${f}" value="${v ?? ''}" placeholder="${ph}" title="${esc(tip)}">`;
    el.innerHTML = `<table class="cp-t"><thead><tr><th>Token</th><th title="Tokens held">Qty</th><th title="Average entry = total paid ÷ quantity (includes impact, fee, tax)">Avg entry</th><th title="Live DexScreener price">Price</th><th title="Quantity × live price">Value</th><th title="Value − cost">P/L</th><th title="Estimated USD if you sold everything now (impact, LP fee, sell tax; $0 if the sell test says it cannot be sold)">Exit est.</th><th title="Latest buy/sell test verdict">Sell test</th><th title="Auto-rules (paper): take-profit %, stop-loss %, trailing stop %, time stop in minutes. Empty = off.">TP % · SL % · Trail % · Min</th><th>Sell</th></tr></thead><tbody>${ps
      .map(([k, p]) => {
        const v = valueOf(p);
        const pl = v - p.cost;
        const ex = exitValue(p, costs(p.chainId, p.address, 'sell'));
        return `<tr><td><b>${esc(p.symbol)}</b> <span class="cp-chain">${esc(chainOf(p.chainId).label)}</span><br><small class="cp-mut" title="Opened ${esc(new Date(p.opened).toLocaleString())}">${ago(p.opened)} · <a href="#" data-open="${esc(k)}" title="Open in the Coin drawer">open</a></small></td><td>${qtyFmt(p.qty)}</td><td>${px(avgEntry(p))}</td><td>${px(p.lastPrice)}</td><td>${usd(v)}</td><td class="${signCls(pl)}">${usd(pl)}<br><small>${pct(p.cost > 0 ? (pl / p.cost) * 100 : 0)}</small></td><td title="Exit after costs">${usd(ex)}</td><td>${chip(p.chainId, p.address)}</td><td class="cp-rules">${inp(k, 'tp', p.rules.tp, 'Take profit: sell all at +x% vs average entry', 'TP')}${inp(k, 'sl', p.rules.sl, 'Stop loss: sell all at −x% vs average entry', 'SL')}${inp(k, 'trail', p.rules.trail, 'Trailing stop: sell when price drops x% from the highest price seen since entry', 'Tr')}${inp(k, 'timeMin', p.rules.timeMin, 'Time stop: sell after x minutes in the position', 'Min')}</td><td class="cp-sells">${[25, 50, 100].map((f) => `<button class="cp-mini" data-sell="${esc(k)}" data-f="${f / 100}" title="Paper-sell ${f}% at the live price">${f}%</button>`).join('')}</td></tr>`;
      })
      .join('')}</tbody></table>`;
  };

  const render = () => {
    renderKpis();
    renderPick();
    renderList();
    $('msg').innerHTML = msg;
  };
  const say = (m: string, cls = 'cp-mut') => {
    msg = m ? `<span class="${cls}">${m}</span>` : '';
    $('msg').innerHTML = msg;
  };

  const choose = (p: TokenPair) => {
    sel = p;
    results = [];
    confirmFail = false;
    if (!reportOf(p.chainId, p.address) && !monitor.isRunning(p.chainId, p.address)) void monitor.test(p.chainId, p.address, p.symbol).catch(() => undefined);
    render();
  };

  const find = async () => {
    const q = $<HTMLInputElement>('q').value;
    if (!q.trim()) return;
    sel = undefined;
    say('<i class="cp-spin"></i>Looking up…');
    try {
      results = await lookup(q);
      say(results.length ? '' : 'No DEX pair found for that.', 'cp-warn');
      if (results.length === 1) choose(results[0]);
      else render();
    } catch (e) {
      say(esc(e instanceof Error ? e.message : String(e)), 'cp-dn');
    }
  };

  const doBuy = () => {
    if (!sel) return say('Pick a token first.', 'cp-warn');
    const r = reportOf(sel.chainId, sel.address);
    if (r?.verdict === 'FAIL' && !confirmFail) {
      confirmFail = true;
      return say(`Sell test FAILED for ${esc(sel.symbol)}: ${esc(r.reasons.find((x) => x.level === 'fail')?.text ?? '')}. Click Buy again to paper-buy anyway.`, 'cp-dn');
    }
    fresh(true);
    const res = buy(wallet, { chainId: sel.chainId, address: sel.address, symbol: sel.symbol, pairAddress: sel.pairAddress }, amount(), { price: sel.priceUsd, liquidityUsd: sel.liquidityUsd }, costs(sel.chainId, sel.address, 'buy'));
    if (!res.ok) return say(esc(res.error), 'cp-dn');
    wallet = res.wallet;
    confirmFail = false;
    saveWallet();
    emitCoinTrade(paperTradeDetail(res.trade, sel.pairAddress));
    startPrices();
    say(`Paper-bought ${qtyFmt(res.trade.qty)} ${esc(sel.symbol)} for ${usd(res.trade.usd)} (impact ${res.trade.impactPct.toFixed(2)}%, fee ${res.trade.feePct}%, tax ${res.trade.taxPct}%).${r ? '' : ' Sell test still running: tax assumed 0 for this fill.'}`, 'cp-up');
  };

  const onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const b = t.closest<HTMLElement>('[data-act],[data-amt],[data-pick],[data-tab],[data-sell],[data-st],[data-open]');
    if (!b) return;
    if (b.dataset.open) {
      e.preventDefault();
      const p = wallet.positions[b.dataset.open];
      if (p) document.dispatchEvent(new CustomEvent('trademax:coin-open', { detail: { chainId: p.chainId, address: p.address } }));
      return;
    }
    if (b.dataset.amt) {
      $<HTMLInputElement>('amt').value = b.dataset.amt;
      renderPick();
      return;
    }
    if (b.dataset.pick) return choose(results[Number(b.dataset.pick)]);
    if (b.dataset.tab) {
      tab = b.dataset.tab as typeof tab;
      return renderList();
    }
    if (b.dataset.st) {
      const [chainId, ...rest] = b.dataset.st.split(':');
      return openSellTest(chainId, rest.join(':'));
    }
    if (b.dataset.sell) {
      fresh(true);
      const p = wallet.positions[b.dataset.sell];
      if (!p) return;
      const res = sell(wallet, b.dataset.sell, Number(b.dataset.f), { price: p.lastPrice, liquidityUsd: p.lastLiq }, costs(p.chainId, p.address, 'sell'), Date.now(), 'Manual');
      if (!res.ok) return say(esc(res.error), 'cp-dn');
      wallet = res.wallet;
      saveWallet();
      emitCoinTrade(paperTradeDetail(res.trade, p.pairAddress));
      return say(`Paper-sold ${qtyFmt(res.trade.qty)} ${esc(p.symbol)} for ${usd(res.trade.usd)} · P/L ${usd(res.trade.pnl ?? 0)}${res.trade.taxPct === 100 ? ' (sell test: cannot sell → $0)' : ''}.`, signCls(res.trade.pnl ?? 0));
    }
    const act = b.dataset.act;
    if (act === 'find') void find();
    else if (act === 'buy') doBuy();
    else if (act === 'clearsel') {
      sel = undefined;
      render();
    } else if (act === 'reset') {
      const v = prompt('Reset the paper wallet. Starting balance in USD:', String(wallet.start || DEFAULT_START));
      if (v === null) return;
      const n = Number(v.replace(/[$,\s]/g, ''));
      wallet = newWallet(Number.isFinite(n) && n > 0 ? n : DEFAULT_START);
      saveWallet();
      say(`Paper wallet reset to ${usd(wallet.start, 0)}.`);
    } else if (act === 'resetbal') {
      const raw = $<HTMLInputElement>('startAmt').value;
      const n = Number(String(raw).replace(/[$,\s]/g, ''));
      if (!(Number.isFinite(n) && n > 0)) return say('Enter a positive starting balance.', 'cp-dn');
      if (!confirm(`This clears your paper positions and trade history and sets the balance to ${usd(n, 0)}. Continue?`)) return;
      wallet = resetWallet(n);
      saveWallet();
      say(`Paper wallet reset to ${usd(wallet.start, 0)}.`, 'cp-up');
    }
  };
  const onChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.rule) {
      fresh(true);
      const p = wallet.positions[t.dataset.rule];
      if (!p) return;
      const f = t.dataset.f as keyof Rules;
      const v = t.value.trim() === '' ? undefined : Number(t.value);
      wallet = setRules(wallet, t.dataset.rule, { ...p.rules, [f]: v });
      saveWallet();
      say(`Rules for ${esc(p.symbol)} saved.`);
    }
  };
  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (e.key === 'Enter' && t.dataset.k === 'q') void find();
  };
  const onInput = (e: Event) => {
    if ((e.target as HTMLElement).dataset.k === 'amt') renderPick();
  };
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);
  body.addEventListener('keydown', onKey);
  body.addEventListener('input', onInput);
  // re-render on wallet / monitor changes, but don't clobber a rule input being edited
  const rerender = () => {
    const a = document.activeElement as HTMLElement | null;
    if (a && body.contains(a) && a.classList.contains('cp-rule')) {
      renderKpis();
      return;
    }
    render();
  };
  bus.addEventListener('wallet', rerender);
  bus.addEventListener('monitor', rerender);
  // Paper window already open → a "Paper buy" from the sell test selects the token here.
  const onSelect = (e: Event) => {
    pendingBuy = undefined;
    choose((e as CustomEvent).detail as TokenPair);
  };
  bus.addEventListener('paper-select', onSelect);
  const tick = setInterval(() => $('upd') && ($('upd').textContent = lastPriceAt ? ` prices ${ago(lastPriceAt)} · refresh 20 s` : ''), 5000);
  if (sel) choose(sel);
  render();
  startPrices();
  return () => {
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
    body.removeEventListener('keydown', onKey);
    body.removeEventListener('input', onInput);
    bus.removeEventListener('wallet', rerender);
    bus.removeEventListener('monitor', rerender);
    bus.removeEventListener('paper-select', onSelect);
    clearInterval(tick);
  };
}

// ── Sell test window ────────────────────────────────────────────────────────

let pendingTest: Tok | undefined;
const VCLS: Record<Verdict, string> = { PASS: 'cp-pass', WARN: 'cp-warnb', FAIL: 'cp-failb' };
const yn = (v: boolean | undefined) => (v === true ? '<b class="cp-up">Yes</b>' : v === false ? '<b class="cp-dn">No</b>' : '<b class="cp-mut">?</b>');

function reportHtml(r: SellReport, running: boolean): string {
  const stat = (label: string, v: string, tip: string) => `<div class="cp-stat" title="${esc(tip)}"><small>${label}</small><b>${v}</b></div>`;
  const p = (n: number | undefined) => (n === undefined ? '—' : `${n}%`);
  const lvl = { fail: '✖', warn: '▲', info: 'ℹ', ok: '✔' } as const;
  const pinned = pins.some((x) => tokenKey(x.chainId, x.address) === tokenKey(r.chainId, r.address));
  return `<div class="cp-verdict ${VCLS[r.verdict]}"><div class="cp-vbig" title="PASS = no blocking or warning signal found · WARN = trade possible but risky / unverified · FAIL = a test says selling is blocked or most of the value is taken">${r.verdict}</div>
<div class="cp-vtxt"><b>${esc(r.symbol ?? short(r.address))}</b> <span class="cp-chain">${esc(chainOf(r.chainId).label)}</span> <code class="cp-mut" title="${esc(r.address)}">${esc(short(r.address))}</code><br>
<span title="Did a simulated / quoted buy succeed?">Can buy? ${yn(r.canBuy)}</span> · <span title="Did a simulated / quoted sell succeed?">Can sell? ${yn(r.canSell)}</span> · <small class="cp-mut">tested ${ago(r.at)}${running ? ' · <i class="cp-spin"></i>re-testing' : ''}</small></div>
<div class="cp-vacts"><button class="cp-mini" data-act="retest" title="Run every test again now">↻ Re-test</button><button class="cp-mini${pinned ? ' on' : ''}" data-act="pin" title="Keep re-testing this token every interval and alert on changes">${pinned ? '★ Monitoring' : '☆ Monitor'}</button><button class="cp-mini" data-act="paper" title="Open the paper wallet with this token selected">Paper buy</button><button class="cp-mini" data-act="open" title="Open in the Coin drawer">Open</button></div></div>
<div class="cp-stats">${stat('Round trip', r.roundTripPct === undefined ? '—' : `−${r.roundTripPct}%`, 'Value lost buying then immediately selling: LP fees + price impact + taxes. Measured by our on-chain simulation (EVM) or implied by Jupiter quotes (Solana).')}${stat('Buy tax', p(r.buyTax), 'Tokens withheld on buy vs the router quote (simulation), else honeypot.is / GoPlus.')}${stat('Sell tax', p(r.sellTax), 'Coins withheld on sell vs the router quote (simulation), else honeypot.is / GoPlus.')}${stat('Transfer tax', p(r.transferTax), 'Fee on plain wallet-to-wallet transfers (honeypot.is) or the Token-2022 transfer fee (Solana).')}${stat('Buy gas', r.buyGas ? r.buyGas.toLocaleString() : '—', 'Gas used by the simulated buy. Very high gas can signal heavy hidden logic.')}${stat('Sell gas', r.sellGas ? r.sellGas.toLocaleString() : '—', 'Gas used by the simulated sell.')}${stat('Max tx', r.maxTxPct === undefined ? 'none found' : `${r.maxTxPct}%`, 'Largest single transaction allowed, % of supply (from common view functions).')}${stat('Max wallet', r.maxWalletPct === undefined ? 'none found' : `${r.maxWalletPct}%`, 'Largest balance one wallet may hold, % of supply.')}</div>
<h4>Findings</h4>${r.reasons.length ? `<ul class="cp-reasons">${r.reasons.map((x) => `<li class="cp-l-${x.level}"><i>${lvl[x.level]}</i>${esc(x.text)} <span class="cp-src" title="The test that produced this">${esc(x.source)}</span></li>`).join('')}</ul>` : '<div class="cp-mut">No warnings from any test.</div>'}
<h4>Tests run</h4><table class="cp-tests">${r.tests.map((t) => `<tr><td><span class="cp-dot ${t.ok === true ? 'ok' : t.ok === false ? 'bad' : 'na'}"></span>${esc(t.name)}</td><td class="cp-mut">${esc(t.detail)}</td></tr>`).join('')}</table>
<div class="cp-foot">Simulations and third-party data at the latest block — not a guarantee. Owners can change taxes, limits or pause trading later; monitored tokens are re-tested automatically. Not financial advice.</div>`;
}

function buildSellTest(body: HTMLElement): () => void {
  let cur: Tok | undefined = pendingTest;
  pendingTest = undefined;
  let err = '';
  let showAlerts = false;
  body.innerHTML = `<div class="cp-root">
<div class="cp-bar">
  <select data-k="chain" title="Chain (Auto = detect from DexScreener)"><option value="">Auto chain</option>${CHAINS.filter((c) => c.evm || c.id === 'solana').map((c) => `<option value="${c.id}">${esc(c.label)}${EVM[c.id]?.router ? ' ★' : c.id === 'solana' ? ' ★' : ''}</option>`).join('')}</select>
  <input data-k="addr" type="search" placeholder="Paste token contract / mint address…" spellcheck="false">
  <button class="cp-go" data-act="run" title="Run the buy / sell test (no real funds)">Test buy &amp; sell</button>
</div>
<div class="cp-mut cp-hint">★ = full simulation (Ethereum, BNB Chain, Base, Polygon, Arbitrum, OP, Linea via V2 routers · Solana via Jupiter). Other EVM chains: contract probes + GoPlus.</div>
<div data-k="out" class="cp-out"></div>
<div class="cp-mon"><div class="cp-monh"><b>Auto-test monitor</b>
 <label title="How often tracked tokens are re-tested">every <select data-k="iv">${[5, 10, 15, 30, 60].map((m) => `<option value="${m}"${m === monitor.store.intervalMin ? ' selected' : ''}>${m} min</option>`).join('')}</select></label>
 <label title="Also auto-test every token on the Coin watchlist"><input type="checkbox" data-k="wl"${monitor.store.includeWatchlist ? ' checked' : ''}> watchlist</label>
 <button class="cp-mini" data-act="alerts" data-k="alertsBtn" title="Changes detected by re-tests">Alerts</button></div>
 <div data-k="mon"></div></div>
</div>`;
  const $ = <T extends HTMLElement = HTMLElement>(k: string) => body.querySelector<T>(`[data-k="${k}"]`)!;

  const renderOut = () => {
    const out = $('out');
    if (err) {
      out.innerHTML = `<div class="cp-dn cp-pad">${esc(err)}</div>`;
      return;
    }
    if (!cur) {
      out.innerHTML = '<div class="cp-empty">Paste an address. EVM tokens are bought and sold in a simulated transaction on the latest block (eth_call with a state override — nothing is broadcast, no funds used), plus contract probes, honeypot.is and GoPlus. Solana tokens get a Jupiter round-trip quote, a mint / Token-2022 extension check, GoPlus and RugCheck.</div>';
      return;
    }
    const r = reportOf(cur.chainId, cur.address);
    const running = monitor.isRunning(cur.chainId, cur.address);
    out.innerHTML = r ? reportHtml(r, running) : `<div class="cp-pad"><i class="cp-spin"></i>Testing ${esc(short(cur.address))} on ${esc(chainOf(cur.chainId).label)}…</div>`;
  };
  const renderMon = () => {
    const list = tracked();
    const n = monitor.store.alerts.length;
    $('alertsBtn').textContent = `Alerts${n ? ` (${n})` : ''}`;
    if (showAlerts) {
      $('mon').innerHTML = n
        ? `<ul class="cp-alerts">${monitor.store.alerts.map((a) => `<li><small class="cp-mut">${hhmm(a.at)}</small> <b>${esc(a.symbol ?? short(a.address))}</b> <span class="cp-chain">${esc(chainOf(a.chainId).label)}</span> ${esc(a.changes.join(' · '))}</li>`).join('')}</ul><button class="cp-mini" data-act="clearalerts">Clear alerts</button>`
        : '<div class="cp-mut cp-pad">No changes detected yet.</div>';
      return;
    }
    $('mon').innerHTML = list.length
      ? `<table class="cp-t cp-mont"><tbody>${list
          .map((t) => {
            const r = reportOf(t.chainId, t.address);
            return `<tr><td><b>${esc(r?.symbol ?? t.symbol ?? short(t.address))}</b> <span class="cp-chain">${esc(chainOf(t.chainId).label)}</span></td><td class="cp-mut">${esc(t.why)}</td><td>${chip(t.chainId, t.address)}</td><td class="cp-mut" title="Round trip / buy tax / sell tax">${r ? `${r.roundTripPct !== undefined ? `−${r.roundTripPct}%` : '—'} · ${r.buyTax ?? '—'}% / ${r.sellTax ?? '—'}%` : ''}</td><td class="cp-mut">${r ? ago(r.at) : 'queued'}</td></tr>`;
          })
          .join('')}</tbody></table>`
      : '<div class="cp-mut cp-pad">Nothing tracked yet. Paper positions, ☆ Monitor-pinned tokens and (if ticked) watchlist tokens are re-tested automatically.</div>';
  };
  const render = () => {
    renderOut();
    renderMon();
  };

  const run = async (t?: Tok) => {
    err = '';
    if (!t) {
      const a = $<HTMLInputElement>('addr').value.trim();
      if (!isEvmAddress(a) && !isSolanaAddress(a)) {
        err = 'That is not an EVM (0x…) or Solana address.';
        return render();
      }
      cur = undefined;
      renderOut();
      $('out').innerHTML = '<div class="cp-pad"><i class="cp-spin"></i>Detecting chain…</div>';
      const chainId = $<HTMLSelectElement>('chain').value || (await chainFor(a));
      if (!chainId) {
        err = 'Could not detect the chain: pick it in the list.';
        return render();
      }
      t = { chainId, address: a };
    }
    cur = t;
    $<HTMLInputElement>('addr').value = t.address;
    render();
    try {
      await monitor.test(t.chainId, t.address, t.symbol);
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    render();
  };

  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act],[data-st]');
    if (!b) return;
    if (b.dataset.st) {
      const [chainId, ...rest] = b.dataset.st.split(':');
      showAlerts = false;
      return void run({ chainId, address: rest.join(':') });
    }
    const act = b.dataset.act;
    if (act === 'run') void run();
    else if (act === 'retest' && cur) void run(cur);
    else if (act === 'pin' && cur) {
      const k = tokenKey(cur.chainId, cur.address);
      const i = pins.findIndex((x) => tokenKey(x.chainId, x.address) === k);
      if (i >= 0) pins.splice(i, 1);
      else pins.push({ chainId: cur.chainId, address: cur.address, symbol: reportOf(cur.chainId, cur.address)?.symbol });
      savePins();
      render();
    } else if (act === 'open' && cur) document.dispatchEvent(new CustomEvent('trademax:coin-open', { detail: { chainId: cur.chainId, address: cur.address } }));
    else if (act === 'paper' && cur) void openPaperWith(cur);
    else if (act === 'alerts') {
      showAlerts = !showAlerts;
      renderMon();
    } else if (act === 'clearalerts') {
      monitor.store.alerts = [];
      lsSet(MKEY, JSON.stringify(monitor.store));
      renderMon();
    }
  };
  const onChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.k === 'iv') monitor.setInterval(Number(t.value));
    else if (t.dataset.k === 'wl') {
      monitor.store.includeWatchlist = t.checked;
      lsSet(MKEY, JSON.stringify(monitor.store));
      renderMon();
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.target as HTMLElement).dataset.k === 'addr') void run();
  };
  const onShow = (e: Event) => void run((e as CustomEvent).detail as Tok);
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);
  body.addEventListener('keydown', onKey);
  bus.addEventListener('monitor', render);
  bus.addEventListener('wallet', renderMon);
  bus.addEventListener('selltest-show', onShow);
  const tick = setInterval(renderMon, 15_000);
  render();
  if (cur) {
    const t = cur;
    if (!reportOf(t.chainId, t.address)) void run(t);
    else $<HTMLInputElement>('addr').value = t.address;
  }
  return () => {
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
    body.removeEventListener('keydown', onKey);
    bus.removeEventListener('monitor', render);
    bus.removeEventListener('wallet', renderMon);
    bus.removeEventListener('selltest-show', onShow);
    clearInterval(tick);
  };
}

// ── Opening windows ─────────────────────────────────────────────────────────

let sellOpen = 0;
const open = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
function openSellTest(chainId: string, address: string) {
  const t = { chainId, address };
  if (sellOpen > 0) emit('selltest-show', t);
  else pendingTest = t;
  open('coin-selltest');
}
async function openPaperWith(t: Tok) {
  const p = (await dexTokens([t]).catch(() => [])).filter((x) => x.address.toLowerCase() === t.address.toLowerCase());
  pendingBuy = bestPairs(p)[0];
  open('coin-paper');
  if (pendingBuy) emit('paper-select', pendingBuy);
}

// ── Styles + mount ──────────────────────────────────────────────────────────

const CSS = `
.cp-root{display:flex;flex-direction:column;gap:6px;height:100%;min-height:0;font:12px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:6px;box-sizing:border-box;overflow:auto}
.cp-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(10px)}
.cp-bar input,.cp-bar select,.cp-mon select,.cp-rule{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:4px 7px;font:inherit}
.cp-bar input[type=search]{min-width:220px;flex:1}
.cp-sep{width:1px;align-self:stretch;background:rgba(255,255,255,.08)}
.cp-seg{display:inline-flex;border:1px solid rgba(255,255,255,.12);border-radius:8px;overflow:hidden}
.cp-seg button{background:transparent;border:0;color:inherit;padding:4px 8px;cursor:pointer;font:inherit;opacity:.8}.cp-seg button:hover{background:rgba(255,255,255,.07)}
.cp-go{background:linear-gradient(135deg,#26a69a,#00897b);border:0;color:#fff;border-radius:8px;padding:5px 14px;font-weight:600;cursor:pointer}
.cp-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);color:inherit;border-radius:6px;padding:2px 8px;cursor:pointer;font:inherit}
.cp-mini:hover{background:rgba(255,255,255,.12)}.cp-mini.on{color:#ffca28;border-color:rgba(255,202,40,.4)}
.cp-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:6px}
.cp-kpi,.cp-stat{background:linear-gradient(160deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:6px 9px;display:flex;flex-direction:column;cursor:help}
.cp-kpi small,.cp-stat small{opacity:.6;font-size:10.5px}.cp-kpi b{font-size:15px}.cp-stat b{font-size:13px}
.cp-picks{display:flex;flex-wrap:wrap;gap:4px}
.cp-pick{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.09);border-radius:8px;color:inherit;padding:4px 8px;cursor:pointer;font:inherit;text-align:left}.cp-pick:hover{background:rgba(38,166,154,.15)}
.cp-sel{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;padding:6px 8px;border-radius:10px;background:rgba(38,166,154,.07);border:1px solid rgba(38,166,154,.25)}
.cp-selst{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.cp-msg{min-height:15px;font-size:11.5px}
.cp-tabs{display:flex;gap:2px;border-bottom:1px solid rgba(255,255,255,.07);align-items:center}
.cp-tabs button{background:none;border:0;border-bottom:2px solid transparent;color:inherit;padding:5px 9px;cursor:pointer;opacity:.7;font:inherit}.cp-tabs button.on{opacity:1;border-bottom-color:#26a69a;font-weight:600}
.cp-tabs span{margin-left:auto;font-size:10.5px}
.cp-wrap{flex:1;min-height:120px;overflow:auto;border-radius:10px;border:1px solid rgba(255,255,255,.07);background:rgba(0,0,0,.12)}
.cp-t{width:100%;border-collapse:collapse;white-space:nowrap}
.cp-t th{position:sticky;top:0;background:rgba(22,26,32,.96);text-align:right;padding:5px 6px;font-weight:600;font-size:11px;border-bottom:1px solid rgba(255,255,255,.1);cursor:help}
.cp-t td{padding:4px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.045);vertical-align:middle}
.cp-t td:first-child,.cp-t th:first-child{text-align:left}.cp-t tbody tr:hover{background:rgba(255,255,255,.035)}
.cp-t a{color:#80cbc4}.cp-note{max-width:240px;overflow:hidden;text-overflow:ellipsis;text-align:left!important}
.cp-rules{display:flex;gap:3px;justify-content:flex-end}.cp-rule{width:50px;padding:2px 4px}
.cp-sells{display:flex;gap:3px;justify-content:flex-end}
.cp-chain{font-size:10px;padding:0 5px;border-radius:6px;background:rgba(66,165,245,.15);color:#90caf9}
.cp-mut{opacity:.6}.cp-up{color:#26a69a}.cp-dn{color:#ef5350}.cp-warn{color:#ffb300}
.cp-chip{display:inline-flex;align-items:center;gap:3px;padding:1px 8px;border-radius:10px;font-size:10.5px;font-weight:700;border:1px solid transparent;cursor:pointer;font-family:inherit}
.cp-pass{background:rgba(38,166,154,.18);color:#4db6ac;border-color:rgba(38,166,154,.4)}
.cp-warn.cp-chip,.cp-warnb{background:rgba(255,179,0,.15);color:#ffca28;border-color:rgba(255,179,0,.35)}
.cp-fail,.cp-failb{background:rgba(239,83,80,.16);color:#ef5350;border-color:rgba(239,83,80,.4)}
.cp-none{background:rgba(255,255,255,.06);color:#aaa}
.cp-empty,.cp-pad{padding:10px}.cp-empty{opacity:.7}
.cp-hint{font-size:10.5px;padding:0 4px}
.cp-out{display:flex;flex-direction:column;gap:6px}
.cp-verdict{display:flex;gap:12px;align-items:center;padding:10px;border-radius:12px;border:1px solid;flex-wrap:wrap;backdrop-filter:blur(10px)}
.cp-vbig{font-size:26px;font-weight:800;letter-spacing:.5px;cursor:help}.cp-vtxt{flex:1;min-width:200px;color:var(--text,#e6e6e6)}.cp-vacts{display:flex;gap:4px;flex-wrap:wrap}
.cp-stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:5px}
.cp-out h4{margin:6px 0 2px;font-size:12px}
.cp-reasons{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.cp-reasons li{padding:3px 7px;border-radius:7px;background:rgba(255,255,255,.03)}.cp-reasons i{font-style:normal;display:inline-block;width:16px}
.cp-l-fail{color:#ef9a9a;background:rgba(239,83,80,.09)!important}.cp-l-warn{color:#ffe082}.cp-l-info{opacity:.75}
.cp-src{font-size:10px;padding:0 5px;border-radius:6px;background:rgba(255,255,255,.07);color:#bbb;margin-left:4px}
.cp-tests{width:100%;border-collapse:collapse}.cp-tests td{padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.05);vertical-align:top}.cp-tests td:first-child{white-space:nowrap;width:1%}
.cp-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px;background:#777}.cp-dot.ok{background:#26a69a}.cp-dot.bad{background:#ef5350}
.cp-mon{border-radius:10px;border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.025);padding:6px}
.cp-monh{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:4px}.cp-monh button{margin-left:auto}
.cp-alerts{margin:0;padding:0 0 0 14px;max-height:200px;overflow:auto}.cp-alerts li{margin:2px 0}
.cp-foot{font-size:10.5px;opacity:.6;padding:2px 4px}
.cp-set{border-radius:10px;border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.025);padding:6px 8px}
.cp-set summary{cursor:pointer;opacity:.85}.cp-set>summary{list-style:revert}
.cp-setrow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0 3px}
.cp-set input{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:4px 7px;font:inherit}
.cp-spin{display:inline-block;width:9px;height:9px;border:2px solid rgba(255,255,255,.25);border-top-color:#26a69a;border-radius:50%;animation:cpspin .8s linear infinite;margin-right:4px;vertical-align:-1px}
@keyframes cpspin{to{transform:rotate(360deg)}}
.cp-toasts{position:fixed;right:14px;bottom:14px;display:flex;flex-direction:column;gap:6px;z-index:99999;max-width:380px}
.cp-toast{background:linear-gradient(160deg,rgba(40,44,54,.96),rgba(24,28,34,.96));border:1px solid rgba(255,179,0,.4);color:#ffe082;border-radius:10px;padding:8px 11px;font:12px/1.35 system-ui,sans-serif;box-shadow:0 8px 26px rgba(0,0,0,.4);cursor:pointer;backdrop-filter:blur(10px)}
`;

const GROUP = `<div class="rrow"><button class="rbig" id="cpPaperBtn" title="Paper wallet: practise buys and sells at live prices with a virtual $10,000 — no real funds"><span>📒</span>Paper wallet</button><button class="rbig" id="cpSellBtn" title="Sell test: can this token be bought AND sold? Simulated swap, taxes, pause / blacklist / freeze checks, auto re-test"><span>🧪</span>Sell test</button></div><div class="rcap">Paper</div>`;

let mounted = false;
export function mountCoinPaper(): void {
  if (mounted) return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'coin-paper', title: '📒 Paper wallet — practise trades at live prices (no real funds)', build: buildPaper } }));
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'coin-selltest',
        title: '🧪 Sell test — can it be bought and sold?',
        build: (b: HTMLElement) => {
          sellOpen++;
          const c = buildSellTest(b);
          return () => {
            sellOpen--;
            c();
          };
        },
      },
    }),
  );
  monitor.start();
  // Drawer hand-off: the scanner's "Paper buy" / "Sell test" buttons fire this. Open the right window preselected on
  // the handed token (the manual Find / paste path still works independently).
  const onCoinAction = (e: Event) => {
    const d = (e as CustomEvent<{ action?: string; chainId?: string; address?: string }>).detail;
    if (!d?.chainId || !d.address) return;
    if (d.action === 'paper-buy') void openPaperWith({ chainId: d.chainId, address: d.address });
    else if (d.action === 'sell-test') openSellTest(d.chainId, d.address);
  };
  document.addEventListener('trademax:coin-action', onCoinAction);
  window.addEventListener('trademax:coin-action', onCoinAction);
  if (Object.keys(wallet.positions).length) startPrices();
  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  const ensure = () => {
    if (pane.querySelector('#cpPaperBtn')) return;
    const grp = document.createElement('div');
    grp.className = 'rgroup';
    grp.innerHTML = GROUP;
    grp.querySelector('#cpPaperBtn')!.addEventListener('click', () => open('coin-paper'));
    grp.querySelector('#cpSellBtn')!.addEventListener('click', () => open('coin-selltest'));
    pane.append(grp);
  };
  ensure();
  new MutationObserver(ensure).observe(pane, { childList: true });
}

/** For tests / other modules: current paper wallet snapshot. */
export const paperWallet = (): Wallet => wallet;
export type { Position };
