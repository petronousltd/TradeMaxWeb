/**
 * Coin → Whales ribbon group: "Whale tracker" (tracked wallets, activity feed, smart money, add / import wallets)
 * and "Smart money" windows. The poller (src/coin/whaleTracker.ts) starts at mount — whether or not a window is open —
 * in every page of the app, including the web server's headless 24/7 alert engine, which loads the mirrored wallet
 * list. Alerts go through the notification outbox (Tools → Notifications: Telegram / WhatsApp / email); while the
 * server engine runs, the outbox holds the browser tab's copy so each alert is sent once.
 * Read-only: nothing here trades, signs or connects a wallet.
 */
import { deepScan, dexTokenPairs, gtPools, hostStatus } from '../coin/api';
import { AUTO_KEY, autoScanOnce, loadAutoCfg, type AutoRun, type AutoScanCfg } from '../coin/whaleAutoScan';
import { CHAINS, chainOf, explorerUrl } from '../coin/chains';
import { coinKey, loadCoinKeys, setCoinKey } from '../coin/keys';
import {
  CFG_KEY,
  filterHolders,
  MAX_WALLETS,
  moveWord,
  poolBuyers,
  short,
  validAddress,
  WhaleTracker,
  type Alert,
  type TrackedWallet,
  type WalletSource,
} from '../coin/whaleTracker';
import { getOutbox, notifyOut } from '../notify/outbox';

const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);
const usd = (v: number) => (!v ? '$0' : v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${v.toFixed(v < 10 ? 2 : 0)}`);
const ago = (t?: number) => {
  if (!t) return '—';
  const s = Math.max(0, (Date.now() - t) / 1000);
  return s < 60 ? `${Math.round(s)}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${(s / 3600).toFixed(1)}h ago` : `${Math.round(s / 86400)}d ago`;
};
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const SOURCE_NAME = 'Whale tracker';
const SMART_NAME = 'Smart money';
/** Chains a wallet can be tracked on (Solana + EVM). */
const WALLET_CHAINS = CHAINS.filter((c) => c.id === 'solana' || c.evm);

let tracker: WhaleTracker | undefined;
const isEngine = () => (window as unknown as { trademaxWeb?: { status(): { role: string } } }).trademaxWeb?.status().role === 'worker';
const engineRuns = () => !!(window as unknown as { trademaxWeb?: { status(): { worker?: boolean } } }).trademaxWeb?.status().worker;

function sendAlert(a: Alert): void {
  notifyOut({ kind: 'strategy', source: a.kind === 'smart' ? SMART_NAME : SOURCE_NAME, stage: a.kind, title: a.title, status: a.status, body: a.body, symbol: a.symbol, ts: a.ts, dedupeKey: a.dedupeKey, entry: false, scanned: true });
}

// ── Auto scan: finds whale wallets by itself (hot pools → their largest recent buyers). ──
let autoCfg: AutoScanCfg = loadAutoCfg(lsGet(AUTO_KEY));
let autoLast: AutoRun | undefined;
let autoBusy = false;
let autoNext = 0;
const autoRecent = new Map<string, number>();
function lsGet(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function saveAuto(): void {
  try {
    localStorage.setItem(AUTO_KEY, JSON.stringify(autoCfg));
  } catch {
    /* storage full / blocked: the setting lasts for this session */
  }
}
/** One runner only: the 24/7 server engine when it runs, otherwise this app. */
const autoHere = () => isEngine() || !engineRuns();
async function runAutoScan(force = false): Promise<void> {
  if (autoBusy || (!force && (!autoCfg.on || !autoHere() || Date.now() < autoNext))) return;
  autoBusy = true;
  autoNext = Date.now() + autoCfg.everyMin * 60_000;
  rerenderAll();
  const t = getTracker();
  try {
    autoLast = await autoScanOnce(
      {
        trending: (c) => gtPools('trending', c),
        buyers: (c, pool, min) => poolBuyers(c, pool, min),
        wallets: () => t.cfg.wallets,
        state: (id) => t.state(id),
        add: (w) => t.add(w),
        remove: (id) => t.remove(id),
        now: () => Date.now(),
      },
      autoCfg,
      autoRecent,
    );
  } catch (e) {
    autoLast = { at: Date.now(), tokens: [], added: 0, removed: 0, errors: [e instanceof Error ? e.message : String(e)] };
  } finally {
    autoBusy = false;
    rerenderAll();
  }
}
function autoHtml(): string {
  const n = getTracker().cfg.wallets.filter((w) => w.auto).length;
  const last = autoLast
    ? `last: ${autoLast.tokens.length ? esc(autoLast.tokens.join(', ')) : 'no new hot token'} · +${autoLast.added}${autoLast.removed ? ` −${autoLast.removed}` : ''}${autoLast.errors.length ? ` · ⚠ ${esc(autoLast.errors[0])}` : ''}`
    : '';
  const where = autoHere() ? '' : ' · runs in the server engine';
  const tip = `Auto scan: every ${autoCfg.everyMin} min, the hottest pools on ${autoCfg.chains.map((c) => chainOf(c).label).join(' / ')} (≥ ${usd(autoCfg.minLiqUsd)} liquidity) → their largest recent buyers (≥ ${usd(autoCfg.minBuyUsd)}) are tracked as 🤖 auto wallets, at most ${autoCfg.maxAuto}. An auto wallet with no move for ${autoCfg.staleH} h is swapped out; wallets you add are never removed. Read-only.`;
  return `<div class="wh-status wh-auto" title="${esc(tip)}"><button class="wh-go${autoCfg.on ? '' : ' wh-off'}" data-act="auto-toggle">🤖 Auto scan ${autoCfg.on ? 'ON' : 'OFF'}</button><button class="wh-mini" data-act="auto-now"${autoBusy ? ' disabled' : ''}>${autoBusy ? 'Scanning…' : 'Scan now'}</button><span class="wh-mut">${n}/${autoCfg.maxAuto} auto wallets${autoCfg.on && !autoBusy && autoNext > Date.now() ? ` · next in ${Math.ceil((autoNext - Date.now()) / 60_000)} min` : ''}${where}</span>${last ? `<span class="wh-mut">· ${last}</span>` : ''}</div>`;
}

function getTracker(): WhaleTracker {
  tracker ??= new WhaleTracker({ etherscanKey: () => coinKey('etherscanKey'), onAlert: sendAlert });
  return tracker;
}

const CSS = `
.wh-root{display:flex;flex-direction:column;gap:6px;height:100%;min-height:0;font:12px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:6px;box-sizing:border-box;overflow:auto;container:wh / inline-size}
.wh-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(10px)}
.wh-bar input,.wh-bar select,.wh-set input{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:4px 7px;font:inherit}
.wh-bar input.wh-addr{flex:1;min-width:220px}.wh-bar input.wh-lbl{width:120px}
.wh-go{background:linear-gradient(135deg,#26a69a,#00897b);border:0;color:#fff;border-radius:8px;padding:5px 12px;font-weight:600;cursor:pointer}
.wh-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);color:inherit;border-radius:6px;padding:2px 8px;cursor:pointer;font:inherit}
.wh-mini.on{color:#ffca28;border-color:rgba(255,202,40,.4)}
.wh-auto{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.wh-auto .wh-go{padding:3px 10px}
.wh-go.wh-off{background:rgba(255,255,255,.08);color:inherit;border:1px solid rgba(255,255,255,.15)}
.wh-mini:disabled{opacity:.5;cursor:default}
.wh-seg{display:inline-flex;border:1px solid rgba(255,255,255,.12);border-radius:8px;overflow:hidden}.wh-seg button{background:transparent;border:0;color:inherit;padding:4px 9px;cursor:pointer;font:inherit;opacity:.75}.wh-seg button.on{background:rgba(38,166,154,.28);opacity:1;font-weight:600}
.wh-status{font-size:11px;opacity:.85;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.wh-card{background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.07);border-radius:10px;padding:6px 8px;min-height:0}
/* The root is the one scroll area: its sections keep their full height (never squashed under their content). */
.wh-root>*{flex-shrink:0}
.wh-card-h{display:flex;flex-wrap:wrap;gap:2px 8px;align-items:baseline;margin-bottom:4px}.wh-card-h b{white-space:nowrap}.wh-card-h small{opacity:.6;min-width:0}
.wh-grid{display:grid;grid-template-columns:3fr 2fr;gap:6px;flex-shrink:0}
.wh-t{width:100%;border-collapse:collapse}.wh-t th{position:sticky;top:0;background:rgba(20,22,28,.92);text-align:left;font-weight:600;padding:4px 5px;font-size:11px;opacity:.85;cursor:help}
.wh-t td{padding:4px 5px;border-bottom:1px solid rgba(255,255,255,.05);vertical-align:middle}.wh-t tr:hover td{background:rgba(255,255,255,.03)}
.wh-scroll{max-height:340px;overflow:auto}
.wh-chip{display:inline-block;background:rgba(255,255,255,.06);border-radius:6px;padding:1px 5px;margin:1px 2px 1px 0;font-size:11px}
.wh-chain{font-size:10px;padding:1px 5px;border-radius:5px;background:rgba(66,165,245,.15);color:#90caf9}
.wh-mut{opacity:.6}.wh-up{color:#26a69a}.wh-dn{color:#ef5350}.wh-warn{color:#ffb300}
.wh-ty{font-weight:700;font-size:10.5px;padding:1px 6px;border-radius:5px}.wh-ty.BUY{background:rgba(38,166,154,.2);color:#4db6ac}.wh-ty.SELL{background:rgba(239,83,80,.2);color:#ef9a9a}.wh-ty.IN{background:rgba(66,165,245,.15);color:#90caf9}.wh-ty.OUT{background:rgba(255,179,0,.15);color:#ffcc80}
.wh-big{font-size:10px;font-weight:700;color:#ffca28;margin-left:4px}
.wh-note{font-size:11px;color:#ffb74d;background:rgba(255,183,77,.08);border:1px solid rgba(255,183,77,.2);border-radius:7px;padding:3px 8px}
.wh-set{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.wh-set label{display:inline-flex;gap:4px;align-items:center}.wh-set input[type=number]{width:72px}
.wh-imp{display:none}.wh-imp.on{display:block}
.wh-tok{cursor:pointer;text-decoration:underline dotted}
.wh-err{color:#ef9a9a;font-size:11px}
.wh-sm{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:6px}
.wh-smc{background:linear-gradient(135deg,rgba(38,166,154,.12),rgba(255,255,255,.02));border:1px solid rgba(38,166,154,.3);border-radius:10px;padding:6px 8px;cursor:pointer}
.wh-smc b.n{font-size:18px;color:#4db6ac}
@media (max-width:900px){.wh-grid{grid-template-columns:1fr}}
@container wh (max-width:400px){.wh-grid{grid-template-columns:1fr}}
`;

interface View {
  body: HTMLElement;
  smartOnly: boolean;
  importMode: 'none' | 'holders' | 'buyers';
  importRows: Array<{ address: string; chainId: string; label: string; info: string; source: WalletSource; from?: TrackedWallet['from'] }>;
  importMsg: string;
  msg: string;
  /** Form values kept across re-renders. */
  form: Record<string, string>;
}
const views = new Set<View>();

function chainOpts(sel: string): string {
  return WALLET_CHAINS.map((c) => `<option value="${esc(c.id)}"${c.id === sel ? ' selected' : ''}>${esc(c.label)}</option>`).join('');
}

function statusHtml(t: WhaleTracker): string {
  const n = t.cfg.wallets.length;
  const next = Math.min(...t.cfg.wallets.map((w) => t.state(w.id).nextAt ?? Infinity));
  const hosts = ['lite-api.jup.ag', 'eth.blockscout.com', 'base.blockscout.com', 'optimism.blockscout.com', 'arbitrum.blockscout.com', 'polygon.blockscout.com', 'api.etherscan.io', 'api.dexscreener.com', 'api.geckoterminal.com'];
  const dots = hosts
    .map((h) => {
      const s = hostStatus.get(h);
      return s ? `<span class="${s.ok ? 'wh-up' : 'wh-dn'}" title="${esc(h)}: ${s.ok ? `OK ${s.ms} ms` : esc(s.error ?? 'error')}">● ${esc(h.split('.')[0] === 'api' ? h.split('.')[1] : h.split('.')[0])}</span>` : '';
    })
    .join(' ');
  const where = isEngine()
    ? 'Running in the server alert engine (24/7)'
    : engineRuns()
      ? 'Server alert engine is on: tracking and alerts continue 24/7 with no browser open'
      : 'Tracking while this app is open (web server: the 24/7 alert engine takes over when it runs)';
  return `<span title="At most ${MAX_WALLETS} wallets: each is polled every ${t.cfg.pollMin} min ±20 % to stay under the free API rate limits">${n}/${MAX_WALLETS} wallets</span>
<span class="wh-mut">·</span><span title="${esc(where)}">${t.cfg.enabled ? (isEngine() || engineRuns() ? '🟢 24/7' : '🟡 this app') : '⏸ paused'}</span>
${Number.isFinite(next) ? `<span class="wh-mut">· next poll ${next <= Date.now() ? 'now' : `in ${Math.ceil((next - Date.now()) / 1000)}s`}</span>` : ''}
<span class="wh-mut">·</span>${dots}`;
}

function walletsHtml(t: WhaleTracker): string {
  if (!t.cfg.wallets.length) return '<div class="wh-mut" style="padding:8px">No wallets yet. Auto scan adds the large buyers of hot tokens (first run within a minute), or paste an address above / import the top holders / large buyers of a token.</div>';
  const rows = [...t.cfg.wallets]
    .sort((a, b) => (t.state(b.id).snap?.totalUsd ?? 0) - (t.state(a.id).snap?.totalUsd ?? 0))
    .map((w) => {
      const s = t.state(w.id);
      const snap = s.snap;
      const top = snap
        ? Object.values(snap.holdings)
            .filter((h) => h.usd > 0)
            .sort((a, b) => b.usd - a.usd)
            .slice(0, 4)
            .map((h) => `<span class="wh-chip" title="${esc(h.name || h.symbol)}: ${h.amount.toLocaleString('en-US', { maximumFractionDigits: 4 })} × $${h.priceUsd.toPrecision(4)}">${esc(h.symbol)} ${usd(h.usd)}</span>`)
            .join('')
        : '';
      const ex = explorerUrl(w.chainId, '')?.replace(/\/token\/?$/, '/address/').replace('/#/token20/', '/#/address/').replace('solscan.io/token/', 'solscan.io/account/');
      const addr = ex ? `<a href="${esc(ex + w.address)}" target="_blank" rel="noopener noreferrer" class="wh-mut" title="${esc(w.address)}">${esc(short(w.address))}</a>` : `<span class="wh-mut" title="${esc(w.address)}">${esc(short(w.address))}</span>`;
      const srcTip = w.source === 'holder' ? `Top holder of ${w.from?.symbol ?? 'a token'}` : w.source === 'buyer' ? `Large buyer of ${w.from?.symbol ?? 'a token'}` : 'Added by you';
      return `<tr data-w="${esc(w.id)}">
<td><input class="wh-mini" data-label="${esc(w.id)}" value="${esc(w.label)}" style="width:110px" title="${esc(srcTip)} · click to rename"><br>${addr}</td>
<td><span class="wh-chain">${esc(chainOf(w.chainId).label)}</span></td>
<td title="${snap ? `Sum of priced holdings (${esc(snap.source)})${snap.estimate ? ' — estimated from transfer history' : ''}. Unpriced tokens (no DEX pair with ≥ $5k liquidity) count as $0.` : 'Not polled yet'}">${snap ? `<b>${usd(snap.totalUsd)}</b>${snap.estimate ? ' <span class="wh-warn">≈</span>' : ''}` : '<span class="wh-mut">…</span>'}</td>
<td>${top || (s.lastError ? `<span class="wh-err" title="${esc(s.lastError)}">⚠ ${esc(s.lastError.slice(0, 60))}</span>` : '<span class="wh-mut">—</span>')}</td>
<td title="Last change seen · last poll ${esc(ago(s.lastPoll))}">${esc(ago(s.lastActivity))}</td>
<td><button class="wh-mini${w.alert ? ' on' : ''}" data-alert="${esc(w.id)}" title="Send this wallet's moves to your notification channels">${w.alert ? '🔔' : '🔕'}</button>
<button class="wh-mini" data-poll="${esc(w.id)}" title="Poll now">↻</button>
<button class="wh-mini" data-rm="${esc(w.id)}" title="Stop tracking">✕</button></td></tr>`;
    })
    .join('');
  return `<table class="wh-t"><thead><tr><th title="Your label (click to rename) and address">Wallet</th><th>Chain</th><th title="Total USD value of priced holdings">Total</th><th title="Largest holdings by USD value">Top holdings</th><th title="Time of the last change in holdings this tracker saw">Last activity</th><th title="Alert toggle · poll now · remove"></th></tr></thead><tbody>${rows}</tbody></table>`;
}

function feedHtml(t: WhaleTracker): string {
  const feed = t.st.feed.slice(0, 150);
  if (!feed.length) return '<div class="wh-mut" style="padding:8px">No moves yet. The first poll of each wallet is its baseline; changes show up from the second poll (2–5 min).</div>';
  const label = (id: string) => t.cfg.wallets.find((w) => w.id === id)?.label ?? short(id.split(':')[1] ?? id);
  return `<table class="wh-t"><thead><tr><th>Time</th><th>Wallet</th><th title="BUY / SELL: the token changed together with an opposite stablecoin or native-coin leg in the same poll (inferred, an estimate). IN / OUT: a transfer with no matching leg.">Move</th><th>Token</th><th title="Size of the change at the current DEX price">USD</th></tr></thead><tbody>${feed
    .map(
      (e) => `<tr><td class="wh-mut" title="${esc(new Date(e.ts).toLocaleString())}">${clock(e.ts)}</td><td>${esc(label(e.walletId))}</td>
<td><span class="wh-ty ${e.type}" title="${e.inferred ? 'Inferred from the swap leg (estimate)' : 'Transfer'}">${esc(moveWord(e))}</span>${e.large ? '<span class="wh-big" title="At or above your LARGE threshold">LARGE</span>' : ''}</td>
<td><span class="wh-tok" data-open="${esc(`${e.chainId}|${e.token}`)}" title="Open in the Coin drawer · ${esc(e.token)}">${esc(e.symbol)}</span> <span class="wh-mut">${esc(chainOf(e.chainId).label)}</span></td>
<td class="${e.delta > 0 ? 'wh-up' : 'wh-dn'}">${e.delta > 0 ? '+' : '−'}${usd(e.usd)}</td></tr>`,
    )
    .join('')}</tbody></table>`;
}

function smartHtml(t: WhaleTracker): string {
  const sig = t.signals();
  const label = (id: string) => t.cfg.wallets.find((w) => w.id === id)?.label ?? short(id);
  const head = `<div class="wh-card-h"><b>🧠 Smart money</b><small title="A token qualifies when at least K different tracked wallets bought it (BUY, or a new position received) within the window">≥ ${t.cfg.smartK} wallets bought within ${t.cfg.smartWindowH} h · not financial advice</small></div>`;
  if (!sig.length) return `${head}<div class="wh-mut">No token bought by ${t.cfg.smartK}+ tracked wallets in the last ${t.cfg.smartWindowH} h.</div>`;
  return `${head}<div class="wh-sm">${sig
    .map(
      (s) => `<div class="wh-smc" data-open="${esc(`${s.chainId}|${s.token}`)}" title="Open ${esc(s.symbol)} in the Coin drawer"><b class="n">${s.wallets.length}</b> wallets · <b>${esc(s.symbol)}</b> <span class="wh-chain">${esc(chainOf(s.chainId).label)}</span><br>
<span title="Sum of the buys at the DEX price when seen">≈ ${usd(s.usd)} bought</span> <span class="wh-mut">· ${esc(ago(s.firstTs))} → ${esc(ago(s.lastTs))}</span><br><small class="wh-mut">${esc(s.wallets.map(label).join(', '))}</small></div>`,
    )
    .join('')}</div>`;
}

function importHtml(v: View): string {
  if (v.importMode === 'none') return '';
  const rows = v.importRows.length
    ? `<table class="wh-t"><thead><tr><th><input type="checkbox" data-impall checked></th><th>Wallet</th><th title="${v.importMode === 'holders' ? 'Share of supply (GoPlus)' : 'USD bought in the recent trades (GeckoTerminal)'}">${v.importMode === 'holders' ? '% supply' : 'Bought'}</th></tr></thead><tbody>${v.importRows
        .map((r, i) => `<tr><td><input type="checkbox" data-imp="${i}" checked></td><td title="${esc(r.address)}">${esc(short(r.address))}</td><td>${esc(r.info)}</td></tr>`)
        .join('')}</tbody></table><div class="wh-bar" style="margin-top:4px"><button class="wh-go" data-act="imp-add">Track selected</button></div>`
    : '';
  return `<div class="wh-card"><div class="wh-card-h"><b>${v.importMode === 'holders' ? 'Import top holders' : 'Import large buyers'}</b><small>${v.importMode === 'holders' ? 'GoPlus top holders, without contracts, LP / locker / burn addresses and labelled exchanges' : 'Signers of the biggest buys in the token’s deepest pool (GeckoTerminal recent trades)'}</small></div>
<div class="wh-bar"><select data-k="imp-chain">${chainOpts(v.form['imp-chain'] ?? 'solana')}</select><input class="wh-addr" data-k="imp-token" placeholder="Token address" value="${esc(v.form['imp-token'] ?? '')}">${v.importMode === 'buyers' ? `<label title="Only trades at least this big">min $<input type="number" data-k="imp-min" value="${esc(v.form['imp-min'] ?? '5000')}" min="0" step="500" style="width:80px"></label>` : ''}<button class="wh-go" data-act="imp-run">Find</button></div>
<div class="wh-status">${esc(v.importMsg)}</div>${rows}</div>`;
}

function settingsHtml(t: WhaleTracker): string {
  const c = t.cfg;
  const ek = coinKey('etherscanKey');
  return `<details class="wh-card"><summary>⚙ Settings</summary><div class="wh-set" style="margin-top:6px">
<label title="Run the poller (here and in the server alert engine)"><input type="checkbox" data-c="enabled"${c.enabled ? ' checked' : ''}>Tracking on</label>
<label title="Send moves and smart-money signals through Tools → Notifications (each wallet also has its own 🔔)"><input type="checkbox" data-c="alerts"${c.alerts ? ' checked' : ''}>Alerts on</label>
<label title="Changes smaller than this are ignored (feed and alerts)">Min move $<input type="number" data-c="minUsd" value="${c.minUsd}" min="0" step="100"></label>
<label title="A move at least this large is flagged LARGE (also stablecoin / native transfers on their own)">LARGE ≥ $<input type="number" data-c="largeUsd" value="${c.largeUsd}" min="0" step="1000"></label>
<label title="Smart money: at least this many tracked wallets…">K <input type="number" data-c="smartK" value="${c.smartK}" min="2" max="20"></label>
<label title="…buying the same token within this many hours">window h <input type="number" data-c="smartWindowH" value="${c.smartWindowH}" min="1" max="72"></label>
<label title="Minutes between polls of each wallet (2–5, ±20 % jitter)">poll min <input type="number" data-c="pollMin" value="${c.pollMin}" min="2" max="5"></label>
<label title="Optional. Etherscan V2 key: tracks wallets on EVM chains without a keyless Blockscout instance (BNB Chain, Avalanche…) and is the fallback when Blockscout refuses. Stored like the other Coin keys.">Etherscan key <input type="password" data-k="ekey" placeholder="${ek ? '•••••• (set)' : 'not set'}" style="width:150px"></label><button class="wh-mini" data-act="ekey">Save key</button>
</div><div class="wh-mut" style="margin-top:4px;font-size:11px">Sources: Solana — Jupiter balances (public RPC fallback) priced by DexScreener; EVM — Blockscout (Ethereum, Base, Optimism, Arbitrum, Polygon) or Etherscan V2 with a key. Alerts filter: Tools → Notifications lists “${SOURCE_NAME}” and “${SMART_NAME}”.</div></details>`;
}

function render(v: View): void {
  const t = getTracker();
  const focus = document.activeElement;
  if (focus instanceof HTMLInputElement && v.body.contains(focus) && (focus.dataset.label || focus.dataset.k || focus.dataset.c)) {
    const st = v.body.querySelector<HTMLElement>('.wh-status[data-main]');
    if (st) st.innerHTML = statusHtml(t);
    return; // do not wipe what the user is typing
  }
  if (v.smartOnly) {
    v.body.innerHTML = `<div class="wh-root"><div class="wh-status" data-main>${statusHtml(t)}</div><div class="wh-card">${smartHtml(t)}</div><div class="wh-note">⚠ Signals from wallet activity, not financial advice. BUY / SELL are inferred and may be wrong; whales also rebalance, bridge or move to exchanges.</div></div>`;
    return;
  }
  v.body.innerHTML = `<div class="wh-root">
<div class="wh-bar"><select data-k="chain" title="Chain of the wallet">${chainOpts(v.form.chain ?? 'solana')}</select><input class="wh-addr" data-k="addr" placeholder="Wallet address to track" value="${esc(v.form.addr ?? '')}"><input class="wh-lbl" data-k="label" placeholder="Label" value="${esc(v.form.label ?? '')}"><button class="wh-go" data-act="add">Add wallet</button>
<span class="wh-seg"><button data-act="imp-holders" class="${v.importMode === 'holders' ? 'on' : ''}" title="Import the top holders of a token">Top holders</button><button data-act="imp-buyers" class="${v.importMode === 'buyers' ? 'on' : ''}" title="Import the largest recent buyers of a token">Large buyers</button></span></div>
${v.msg ? `<div class="wh-status">${esc(v.msg)}</div>` : ''}
<div class="wh-status" data-main>${statusHtml(t)}</div>
${autoHtml()}
${importHtml(v)}
<div class="wh-grid"><div class="wh-card"><div class="wh-card-h"><b>🐋 Tracked wallets</b><small>sorted by total value</small></div><div class="wh-scroll">${walletsHtml(t)}</div></div>
<div class="wh-card"><div class="wh-card-h"><b>Activity</b><small>newest first</small></div><div class="wh-scroll">${feedHtml(t)}</div></div></div>
<div class="wh-card">${smartHtml(t)}</div>
${settingsHtml(t)}
<div class="wh-note">⚠ Read-only wallet watching, not financial advice. Values are estimates at current DEX prices; BUY / SELL are inferred from swap legs. Never trades or connects a wallet.</div></div>`;
}

const rerenderAll = () => {
  for (const v of views) render(v);
};

/** A token handed in by the drawer's "Track whales" button before a whale-tracker window existed. */
let pendingWhales: { chainId: string; address: string } | undefined;

/** Preselects a token in the "Import top holders" panel of a (non-smart) whale-tracker view and runs the import. */
function importHoldersInto(v: View, chainId: string, address: string): void {
  v.importMode = 'holders';
  v.form['imp-chain'] = chainId;
  v.form['imp-token'] = address;
  render(v);
  void runImport(v);
}

/** Drawer hand-off: open the whale tracker and import the token's top holders. If none is open yet, remember it. */
function trackWhalesFor(chainId: string, address: string): void {
  const open = [...views].filter((v) => !v.smartOnly && v.body.isConnected);
  if (open.length) open.forEach((v) => importHoldersInto(v, chainId, address));
  else pendingWhales = { chainId, address };
}

async function runImport(v: View): Promise<void> {
  const chainId = v.form['imp-chain'] ?? 'solana';
  const token = (v.form['imp-token'] ?? '').trim();
  const min = Number(v.form['imp-min'] ?? 5000) || 0;
  if (!validAddress(chainId, token)) {
    v.importMsg = `Not a ${chainOf(chainId).label} token address.`;
    return render(v);
  }
  v.importMsg = 'Looking up…';
  v.importRows = [];
  render(v);
  try {
    const pairs = await dexTokenPairs(chainId, token).catch(() => []);
    const best = [...pairs].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
    const symbol = best?.symbol ?? short(token);
    const from = { chainId, address: token, symbol };
    if (v.importMode === 'holders') {
      const scan = await deepScan({ chainId, address: token }, { code: false });
      const hs = filterHolders(scan.security.topHolders, scan.security.lpHolders);
      v.importRows = hs.map((h, i) => ({ address: h.address, chainId, label: `${symbol} holder #${i + 1}`, info: `${h.pct.toFixed(2)}%${h.tag ? ` · ${h.tag}` : ''}`, source: 'holder', from }));
      v.importMsg = hs.length ? `${hs.length} wallets after removing contracts, LP / lockers, burn and exchange addresses (of ${scan.security.topHolders.length} top holders).` : `No usable top holders (${Object.values(scan.errors)[0] ?? 'GoPlus has no holder list for this token'}).`;
    } else {
      if (!best) throw new Error('No DEX pool found for this token');
      const rows = await poolBuyers(chainId, best.pairAddress, min);
      v.importRows = rows.map((r, i) => ({ address: r.wallet, chainId, label: `${symbol} buyer #${i + 1}`, info: `${usd(r.buyUsd)} in ${r.trades} trades${r.sellUsd ? ` · sold ${usd(r.sellUsd)}` : ''}`, source: 'buyer', from }));
      v.importMsg = rows.length ? `${rows.length} wallets bought ≥ ${usd(min)} in ${symbol}'s deepest pool's recent trades (${best.dexId}).` : `No buyer ≥ ${usd(min)} in the recent trades of ${symbol}'s deepest pool.`;
    }
  } catch (e) {
    v.importMsg = `Failed: ${e instanceof Error ? e.message : String(e)}`;
  }
  render(v);
}

function build(body: HTMLElement, smartOnly: boolean): () => void {
  const v: View = { body, smartOnly, importMode: 'none', importRows: [], importMsg: '', msg: '', form: {} };
  views.add(v);
  const t = getTracker();
  const onClick = (e: Event) => {
    const el = e.target as HTMLElement;
    const open = el.closest<HTMLElement>('[data-open]')?.dataset.open;
    if (open) {
      const [chainId, address] = open.split('|');
      if (address && address !== 'native') document.dispatchEvent(new CustomEvent('trademax:coin-open', { detail: { chainId, address } }));
      return;
    }
    const b = el.closest<HTMLElement>('[data-act],[data-alert],[data-poll],[data-rm]');
    if (!b) return;
    if (b.dataset.alert) {
      const w = t.cfg.wallets.find((x) => x.id === b.dataset.alert);
      if (w) t.update(w.id, { alert: !w.alert });
      return;
    }
    if (b.dataset.poll) {
      const w = t.cfg.wallets.find((x) => x.id === b.dataset.poll);
      if (w) void t.poll(w);
      return;
    }
    if (b.dataset.rm) return t.remove(b.dataset.rm);
    const act = b.dataset.act;
    if (act === 'auto-toggle') {
      autoCfg = { ...autoCfg, on: !autoCfg.on };
      saveAuto();
      if (autoCfg.on) autoNext = 0;
      rerenderAll();
      if (autoCfg.on) void runAutoScan();
      return;
    }
    if (act === 'auto-now') return void runAutoScan(true);
    if (act === 'add') {
      const chainId = v.form.chain ?? 'solana';
      const address = v.form.addr ?? '';
      const label = v.form.label ?? '';
      const why = t.add({ address, chainId, label });
      v.msg = why ?? `Tracking ${label || short(address.trim())} — first poll is the baseline.`;
      if (!why) v.form.addr = v.form.label = '';
      return render(v);
    }
    if (act === 'imp-holders' || act === 'imp-buyers') {
      const m = act === 'imp-holders' ? 'holders' : 'buyers';
      v.importMode = v.importMode === m ? 'none' : m;
      v.importRows = [];
      v.importMsg = '';
      return render(v);
    }
    if (act === 'imp-run') return void runImport(v);
    if (act === 'imp-add') {
      const sel = [...body.querySelectorAll<HTMLInputElement>('[data-imp]')].filter((c) => c.checked).map((c) => v.importRows[Number(c.dataset.imp)]);
      let added = 0;
      const errs = new Set<string>();
      for (const r of sel) {
        if (!r) continue;
        const why = t.add({ address: r.address, chainId: r.chainId, label: r.label, source: r.source, from: r.from });
        if (why) errs.add(why);
        else added++;
      }
      v.msg = `Added ${added} wallet${added === 1 ? '' : 's'}${errs.size ? ` · skipped: ${[...errs].join('; ')}` : ''}.`;
      v.importMode = 'none';
      v.importRows = [];
      return render(v);
    }
    if (act === 'ekey') {
      const inp = body.querySelector<HTMLInputElement>('[data-k="ekey"]');
      void setCoinKey('etherscanKey', inp?.value ?? '').then(() => {
        v.msg = inp?.value.trim() ? 'Etherscan key saved.' : 'Etherscan key cleared.';
        if (inp) inp.value = '';
        render(v);
      });
    }
  };
  // Form fields: remembered on every keystroke so a re-render (new poll results) never loses them.
  const onInput = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.k;
    if (k && k !== 'ekey') v.form[k] = el.value;
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    onInput(e);
    if (el.dataset.k) return;
    if (el.dataset.impall !== undefined) {
      body.querySelectorAll<HTMLInputElement>('[data-imp]').forEach((c) => (c.checked = el.checked));
      return;
    }
    if (el.dataset.label) {
      t.update(el.dataset.label, { label: el.value.trim().slice(0, 40) || short(el.dataset.label.split(':')[1] ?? '') });
      el.blur();
      return;
    }
    const c = el.dataset.c as keyof typeof t.cfg | undefined;
    if (!c) return;
    if (c === 'enabled' || c === 'alerts') (t.cfg[c] as boolean) = el.checked;
    else if (c === 'minUsd' || c === 'largeUsd' || c === 'smartK' || c === 'smartWindowH' || c === 'pollMin') {
      const n = Number(el.value);
      const lim: Record<string, [number, number]> = { minUsd: [0, 1e9], largeUsd: [0, 1e10], smartK: [2, 20], smartWindowH: [1, 72], pollMin: [2, 5] };
      if (Number.isFinite(n)) t.cfg[c] = Math.max(lim[c][0], Math.min(lim[c][1], n));
    }
    el.blur();
    t.saveConfig();
  };
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);
  body.addEventListener('input', onInput);
  render(v);
  // A "Track whales" hand-off arrived before this window existed: import that token's top holders now.
  if (!smartOnly && pendingWhales) {
    const p = pendingWhales;
    pendingWhales = undefined;
    importHoldersInto(v, p.chainId, p.address);
  }
  const off = t.onChange(() => render(v));
  const tick = setInterval(() => {
    const st = body.querySelector<HTMLElement>('.wh-status[data-main]');
    if (st) st.innerHTML = statusHtml(t);
  }, 5000);
  return () => {
    views.delete(v);
    off();
    clearInterval(tick);
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
    body.removeEventListener('input', onInput);
  };
}

let mounted = false;
/** Registers the Whale tracker / Smart money windows, the Coin → Whales ribbon group, and starts the 24/7 poller. */
export function mountCoinWhales(): void {
  if (mounted) return; // idempotent: a second mount would duplicate observers, listeners and the poller
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const reg = (key: string, title: string, b: (body: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build: b } }));
  reg('coin-whales', '🐋 Whale tracker — big wallets, their coins and moves (24/7)', (b) => build(b, false));
  reg('coin-smart', '🧠 Smart money — tokens bought by several tracked wallets', (b) => build(b, true));
  const open = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));

  // Drawer hand-off: the scanner's "Track whales" button fires this. Open the tracker and import the token's top
  // holders (the manual "Add wallet" / "Import top holders / large buyers" paths still work independently).
  const onCoinAction = (e: Event) => {
    const d = (e as CustomEvent<{ action?: string; chainId?: string; address?: string }>).detail;
    if (d?.action !== 'track-whales' || !d.chainId || !d.address) return;
    open('coin-whales');
    trackWhalesFor(d.chainId, d.address);
  };
  document.addEventListener('trademax:coin-action', onCoinAction);
  window.addEventListener('trademax:coin-action', onCoinAction);

  getOutbox().register([
    { name: SOURCE_NAME, group: 'Coin whales' },
    { name: SMART_NAME, group: 'Coin whales' },
  ]);
  const t = getTracker();
  // The wallet list is mirrored: another tab / device (or the server, for the alert engine) changed it.
  window.addEventListener('trademax:state', (e) => {
    if ((e as CustomEvent<{ keys?: string[] }>).detail?.keys?.includes(CFG_KEY)) t.reloadConfig();
  });
  window.addEventListener('storage', (e) => {
    if (e.key === CFG_KEY) t.reloadConfig();
    if (e.key === AUTO_KEY) autoCfg = loadAutoCfg(e.newValue);
  });
  window.addEventListener('trademax:state', (e) => {
    if ((e as CustomEvent<{ keys?: string[] }>).detail?.keys?.includes(AUTO_KEY)) autoCfg = loadAutoCfg(lsGet(AUTO_KEY));
  });
  // Auto scan: first pass ~45 s after start (after the keys and first polls), then every autoCfg.everyMin.
  setTimeout(() => void runAutoScan(), 45_000);
  setInterval(() => void runAutoScan(), 60_000);
  window.addEventListener('pagehide', () => t.flush());
  void loadCoinKeys().finally(() => {
    // Wallets whose chain needs the Etherscan key are only polled once keys are loaded.
    t.start();
  });
  setInterval(rerenderAll, 30_000);

  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  const ensure = () => {
    if (pane.querySelector('[data-whales]')) return;
    const grp = document.createElement('div');
    grp.className = 'rgroup';
    grp.dataset.whales = '1';
    grp.innerHTML = `<div class="rrow">
<button class="rbig" data-wh="coin-whales" title="Track big wallets 24/7: holdings, buys, sells, large transfers; import top holders or large buyers of a token"><span>🐋</span>Whale tracker</button>
<button class="rbig" data-wh="coin-smart" title="Tokens bought by several tracked wallets within a window (not financial advice)"><span>🧠</span>Smart money</button>
</div><div class="rcap">Whales</div>`;
    grp.addEventListener('click', (e) => {
      const k = (e.target as HTMLElement).closest<HTMLElement>('[data-wh]')?.dataset.wh;
      if (k) open(k);
    });
    pane.append(grp);
  };
  ensure();
  // coinMount sets the pane's innerHTML when it mounts: put the group back.
  new MutationObserver(ensure).observe(pane, { childList: true });
}

/** Test / debug access. */
export const _whaleTracker = (): WhaleTracker => getTracker();
