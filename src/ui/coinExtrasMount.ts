/**
 * Coin tab "Tools" ribbon group: Alerts, Launch check, Market, Compare, Calculator — one mini window each.
 *  - Alerts: per-token rules (price level, % change, volume surge, liquidity drop, buy / sell imbalance, safety change,
 *    paid DexScreener promotion), polled politely, fired as a toast + through the app's notification outbox
 *    (Telegram / WhatsApp / email). Rules are mirrored (`trademax.alerts.coin.v1`), so the web server's 24/7 alert
 *    engine runs them too (src/coin/coinAlerts.ts).
 *  - Launch check: sniper / bundle / dev forensics with a "Launch fairness" score (src/coin/launchForensics.ts).
 *  - Market: meme-market regime — majors, meme sector heat, trending, new pools / hour, gas (src/coin/marketContext.ts).
 *  - Compare: 2–4 tokens side by side, best value per row highlighted.
 *  - Calculator: position size, max loss, break-even move and price-impact warning.
 * Events: listens to 'trademax:coin-alert-add' {chainId, address, symbol?}, 'trademax:coin-launch' {chainId, address,
 * pairAddress?}, 'trademax:coin-compare-add' {chainId, address}; dispatches 'trademax:coin-open' {chainId, address}.
 * Estimates are labelled as estimates; not financial advice. Nothing here trades or connects a wallet.
 *
 * Usage (main.ts): mountCoinExtras();
 */
import { deepScan, dexSearch, dexTokens, getJson } from '../coin/api';
import { chainOf, dexscreenerUrl, explorerUrl } from '../coin/chains';
import { CoinAlertEngine, kindInfo, parseOrders, RULES_KEY, RULE_KINDS, ruleText, type AlertRule, type Fired, type KV, type RuleKind } from '../coin/coinAlerts';
import { coinKey, loadCoinKeys } from '../coin/keys';
import { launchCheck, type LaunchReport } from '../coin/launchForensics';
import { compareRow, fetchActivity, fetchGas, fetchMajors, fetchSectors, fetchTrending, positionSize, regime, type Activity, type CompareRow, type Gas, type Major, type Sector, type SizeInput, type TrendCoin } from '../coin/marketContext';
import { bestPairs, type TokenPair, type Win } from '../coin/parsers';
import { ageDays, holdScore, momentumScore, safetyScore, socialScore, socialsOf, type Part } from '../coin/scoring';
import { getOutbox, notifyOut } from '../notify/outbox';

// ── Formatting ─────────────────────────────────────────────────────────────

const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);
function usd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n === 0) return '—';
  const a = Math.abs(n);
  const s = n < 0 ? '−' : '';
  if (a >= 1e12) return `${s}$${(a / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${s}$${(a / 1e3).toFixed(1)}K`;
  return `${s}$${a.toFixed(a < 10 ? 2 : 0)}`;
}
function price(n: number | undefined): string {
  if (n === undefined || !(n > 0) || !Number.isFinite(n)) return '—';
  if (n >= 1) return `$${n.toLocaleString(undefined, { maximumFractionDigits: n >= 1000 ? 0 : 4 })}`;
  const z = Math.floor(-Math.log10(n));
  if (z >= 4) return `$0.0<sub>${z}</sub>${(n * 10 ** (z + 3)).toFixed(0)}`;
  return `$${n.toPrecision(4)}`;
}
const plain = (n: number) => (n >= 1 ? String(+n.toFixed(6)) : String(+n.toPrecision(5)));
const pct = (n: number | undefined, d = 1) => (n !== undefined && Number.isFinite(n) ? `<span class="${n > 0 ? 'cxx-up' : n < 0 ? 'cxx-dn' : ''}">${n > 0 ? '+' : ''}${n.toFixed(d)}%</span>` : '—');
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const ago = (t: number | undefined) => {
  if (!t) return '—';
  const s = Math.max(0, (Date.now() - t) / 1000);
  return s < 60 ? `${Math.round(s)}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${(s / 3600).toFixed(1)}h ago` : `${Math.round(s / 86400)}d ago`;
};
const ageTxt = (p: TokenPair) => {
  const d = ageDays(p);
  if (!Number.isFinite(d)) return '—';
  const m = d * 1440;
  return m < 60 ? `${Math.max(1, Math.round(m))}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(d)}d`;
};
const tip = (t: string) => ` title="${esc(t)}"`;
const NFA = '<div class="cxx-note">Estimates from public data · not financial advice · meme coins are high risk · nothing here trades or connects a wallet.</div>';
const openInDrawer = (chainId: string, address: string) => document.dispatchEvent(new CustomEvent('trademax:coin-open', { detail: { chainId, address } }));
const icon = (p: TokenPair, s = 18) =>
  p.imageUrl && /^https:\/\//.test(p.imageUrl) ? `<img class="cxx-ico" src="${esc(p.imageUrl)}" width="${s}" height="${s}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="cxx-ico cxx-ico0" style="width:${s}px;height:${s}px">${esc(p.symbol.slice(0, 1))}</span>`;
const partsHtml = (parts: Part[]) => `<table class="cxx-parts">${parts.map((x) => `<tr><td>${esc(x.label)}</td><td class="${x.pts > 0 ? 'cxx-up' : x.pts < 0 ? 'cxx-dn' : 'cxx-mut'}">${x.pts > 0 ? '+' : ''}${x.pts}</td><td class="cxx-mut">${esc(x.why)}</td></tr>`).join('')}</table>`;
const stat = (k: string, v: string, help: string) => `<div class="cxx-stat"${tip(help)}><small>${esc(k)}</small><b>${v}</b></div>`;

function enlarge(body: HTMLElement, w: number, h: number) {
  const win = body.closest<HTMLElement>('.mini-win');
  if (!win || parseInt(win.style.width, 10) > 460) return;
  const W = Math.min(w, window.innerWidth - 40);
  const H = Math.min(h, window.innerHeight - 120);
  Object.assign(win.style, { width: `${W}px`, height: `${H}px`, left: `${Math.max(20, (window.innerWidth - W) / 2)}px`, top: `${Math.max(70, (window.innerHeight - H) / 2)}px` });
}

// ── Toast / sound ──────────────────────────────────────────────────────────

let toastBox: HTMLElement | undefined;
function toast(text: string, level: Fired['level']): void {
  if (!toastBox || !toastBox.isConnected) {
    toastBox = document.createElement('div');
    toastBox.className = 'cxx-toasts';
    document.body.append(toastBox);
  }
  const t = document.createElement('div');
  t.className = `cxx-toast cxx-t-${level}`;
  t.textContent = text;
  t.addEventListener('click', () => t.remove());
  toastBox.prepend(t);
  while (toastBox.children.length > 4) toastBox.lastElementChild?.remove();
  setTimeout(() => t.remove(), level === 'danger' ? 20_000 : 9_000);
}

// ── Token picker ───────────────────────────────────────────────────────────

const isAddr = (q: string) => /^0x[0-9a-fA-F]{40}$/.test(q) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q);

async function searchPairs(q: string): Promise<TokenPair[]> {
  const res = await dexSearch(q);
  const low = q.toLowerCase();
  const exact = res.filter((p) => p.address.toLowerCase() === low || p.pairAddress.toLowerCase() === low);
  if (exact.length) {
    const byPair = exact.find((p) => p.pairAddress.toLowerCase() === low);
    return byPair ? [byPair] : [...exact].sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  }
  return bestPairs(res)
    .sort((a, b) => b.liquidityUsd - a.liquidityUsd)
    .slice(0, 10);
}

/** A search box + result list; `onPick` gets the chosen pair. Returns a cleanup. */
function picker(host: HTMLElement, placeholder: string, onPick: (p: TokenPair) => void): () => void {
  host.innerHTML = `<div class="cxx-bar"><input type="search" class="cxx-q" placeholder="${esc(placeholder)}"${tip('Token name, symbol, token address or pair address (any chain DexScreener lists)')}><button class="cxx-go" data-pk="go">Search</button><span class="cxx-status"></span></div><div class="cxx-results" hidden></div>`;
  const q = host.querySelector<HTMLInputElement>('.cxx-q')!;
  const st = host.querySelector<HTMLElement>('.cxx-status')!;
  const list = host.querySelector<HTMLElement>('.cxx-results')!;
  let found: TokenPair[] = [];
  const run = async () => {
    const v = q.value.trim();
    if (!v) return;
    st.innerHTML = '<i class="cxx-spin"></i>Searching…';
    try {
      found = await searchPairs(v);
      st.textContent = found.length ? '' : 'Nothing found.';
      if (found.length === 1 && isAddr(v)) {
        list.hidden = true;
        onPick(found[0]);
        return;
      }
      list.hidden = !found.length;
      list.innerHTML = found
        .map((p, i) => `<button class="cxx-li" data-i="${i}">${icon(p)}<b>${esc(p.symbol)}</b><span class="cxx-chain">${esc(chainOf(p.chainId).label)}</span><span class="cxx-mut">${esc(p.name.slice(0, 26))} · ${esc(p.dexId)}</span><span>${price(p.priceUsd)}</span><span class="cxx-mut"${tip('Pool liquidity')}>liq ${usd(p.liquidityUsd)}</span></button>`)
        .join('');
    } catch (e) {
      st.textContent = `Search failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  };
  const onClick = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('[data-pk=go]')) return void run();
    const b = t.closest<HTMLElement>('[data-i]');
    if (b && host.contains(b)) {
      const p = found[Number(b.dataset.i)];
      list.hidden = true;
      if (p) onPick(p);
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.target === q) void run();
  };
  host.addEventListener('click', onClick);
  host.addEventListener('keydown', onKey);
  return () => {
    host.removeEventListener('click', onClick);
    host.removeEventListener('keydown', onKey);
  };
}

async function pairOf(chainId: string, address: string, pairAddress?: string): Promise<TokenPair | undefined> {
  const pairs = await dexTokens([{ chainId, address }]);
  const want = pairAddress?.toLowerCase();
  return (want && pairs.find((p) => p.pairAddress.toLowerCase() === want)) || [...pairs].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
}

const scanOpts = () => ({ dextoolsKey: coinKey('dextoolsKey') || undefined, birdeyeKey: coinKey('birdeyeKey') || undefined, bitqueryKey: coinKey('bitqueryKey') || undefined });

// ── 1. Alerts ──────────────────────────────────────────────────────────────

const SOURCE = 'Coin alerts';
const localKV: KV = {
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* full */
    }
  },
};

let engine: CoinAlertEngine | undefined;
function getEngine(): CoinAlertEngine {
  engine ??= new CoinAlertEngine({
    kv: localKV,
    pairs: (refs) => dexTokens(refs),
    safety: async (p) => {
      const s = await deepScan(p, scanOpts());
      const r = safetyScore({ pair: p, sec: s.security, code: s.code, evm: !!chainOf(p.chainId).evm });
      return { verdict: r.verdict, score: r.score };
    },
    orders: async (chainId, address) => parseOrders(await getJson(`https://api.dexscreener.com/orders/v1/${encodeURIComponent(chainId)}/${encodeURIComponent(address)}`, 4 * 60_000)),
    onAlert: (f) => {
      toast(`${f.title} — ${f.body}`, f.level);
      try {
        notifyOut({ kind: 'strategy', source: SOURCE, stage: f.kind, title: f.title, body: `${f.body}\n${chainOf(f.chainId).label} · ${f.address}`, status: f.level === 'danger' ? 'ALERT' : 'COIN', symbol: f.symbol, ts: f.ts, dedupeKey: f.dedupeKey, scanned: true });
      } catch {
        /* outbox unavailable */
      }
      document.dispatchEvent(new CustomEvent('trademax:coin-alert', { detail: { alert: f } }));
    },
  });
  return engine;
}

const WINS: Array<[Win, string]> = [
  ['m5', '5m'],
  ['h1', '1h'],
  ['h6', '6h'],
  ['h24', '24h'],
];

interface AlertsView {
  body: HTMLElement;
  pick?: TokenPair;
  kind: RuleKind;
}
const alertViews = new Set<AlertsView>();

function alertForm(v: AlertsView): string {
  const p = v.pick;
  if (!p) return '<div class="cxx-mut cxx-pad">Search a token above, then choose a rule.</div>';
  const k = kindInfo(v.kind);
  const needsWin = v.kind === 'change' || v.kind === 'imbalance';
  const needsDir = v.kind === 'change' || v.kind === 'imbalance';
  const val = v.kind === 'priceAbove' ? plain(p.priceUsd * 1.2) : v.kind === 'priceBelow' ? plain(p.priceUsd * 0.8) : String(k.def);
  const noVal = v.kind === 'safety' || v.kind === 'promo';
  return `<div class="cxx-form">
<div class="cxx-pick">${icon(p, 22)}<b>${esc(p.symbol)}</b><span class="cxx-chain">${esc(chainOf(p.chainId).label)}</span><span class="cxx-mut">${esc(p.dexId)} · ${price(p.priceUsd)} · liq ${usd(p.liquidityUsd)}</span></div>
<label${tip('What to watch')}>Rule <select data-f="kind">${RULE_KINDS.map((x) => `<option value="${x.kind}"${x.kind === v.kind ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
${noVal ? '' : `<label${tip(k.help)}>${v.kind.startsWith('price') ? 'Level ($)' : `Threshold (${esc(k.unit)})`} <input type="number" step="any" min="0" data-f="value" value="${esc(val)}" style="width:110px"></label>`}
${needsWin ? `<label${tip('DexScreener window the rule reads')}>Window <select data-f="win">${WINS.map(([w, t]) => `<option value="${w}"${w === (v.kind === 'imbalance' ? 'm5' : 'h1') ? ' selected' : ''}>${t}</option>`).join('')}</select></label>` : ''}
${needsDir ? `<label${tip(v.kind === 'imbalance' ? 'Buy side or sell side' : 'Direction of the move')}>${v.kind === 'imbalance' ? 'Side' : 'Direction'} <select data-f="dir">${v.kind === 'imbalance' ? '<option value="up">Buys</option><option value="down">Sells</option>' : '<option value="either">Either</option><option value="up">Up</option><option value="down">Down</option>'}</select></label>` : ''}
${v.kind === 'liqDrop' ? `<label${tip('Compared with the highest (price-adjusted) liquidity seen in this many minutes')}>Look-back (min) <input type="number" min="5" max="240" data-f="param" value="60" style="width:64px"></label>` : ''}
${v.kind === 'imbalance' ? `<label${tip('Ignore the rule until the window has at least this many transactions')}>Min txns <input type="number" min="1" data-f="param" value="20" style="width:64px"></label>` : ''}
<label${tip('Minutes before this rule may fire again')}>Cooldown (min) <input type="number" min="0" data-f="cool" value="30" style="width:60px"></label>
<button class="cxx-go" data-a="add">Add rule</button>
<div class="cxx-help">${esc(k.help)}</div></div>`;
}

function renderAlerts(v: AlertsView): void {
  const e = getEngine();
  const rulesEl = v.body.querySelector<HTMLElement>('.cxx-rules');
  const logEl = v.body.querySelector<HTMLElement>('.cxx-log');
  const stEl = v.body.querySelector<HTMLElement>('.cxx-engine');
  if (rulesEl)
    rulesEl.innerHTML = e.rules.length
      ? `<table class="cxx-t"><thead><tr><th>Token</th><th>Rule</th><th${tip('What the rule saw on the last poll')}>Now</th><th${tip('Times fired · last time')}>Fired</th><th>On</th><th></th></tr></thead><tbody>${e.rules
          .map((r) => {
            const s = e.states[r.id] ?? {};
            return `<tr><td><button class="cxx-link" data-open="${esc(r.chainId)}|${esc(r.address)}"${tip(`${r.address} — open in the Coin drawer`)}><b>${esc(r.symbol)}</b></button> <span class="cxx-chain">${esc(chainOf(r.chainId).label)}</span></td><td${tip(kindInfo(r.kind).help)}>${esc(ruleText(r))}</td><td class="cxx-mut">${esc(s.last ?? 'waiting for first poll')}</td><td>${s.fired ? `${s.fired} · ${ago(s.lastFired)}` : '<span class="cxx-mut">—</span>'}</td><td><input type="checkbox" data-en="${esc(r.id)}"${r.enabled ? ' checked' : ''}></td><td><button class="cxx-mini" data-del="${esc(r.id)}"${tip('Delete rule')}>✕</button></td></tr>`;
          })
          .join('')}</tbody></table>`
      : '<div class="cxx-mut cxx-pad">No rules yet.</div>';
  if (logEl)
    logEl.innerHTML = e.log.length
      ? e.log
          .slice(0, 40)
          .map((f) => `<div class="cxx-fired cxx-l-${f.level}"><b>${esc(f.title)}</b> <span class="cxx-mut">${esc(new Date(f.ts).toLocaleString())}</span><br><span class="cxx-mut">${esc(f.body)}</span></div>`)
          .join('')
      : '<div class="cxx-mut cxx-pad">Nothing fired yet.</div>';
  if (stEl) {
    const web = !!(window as unknown as { trademaxWeb?: unknown }).trademaxWeb;
    stEl.innerHTML = `<span${tip('One DexScreener call per 30 tokens per poll; deep scan ≤ every 10 min; paid-order list ≤ every 5 min')}>${e.polling ? '<i class="cxx-spin"></i>' : '●'} Polling every ${Math.round(e.pollMs / 1000)} s · last ${ago(e.lastPoll)}${e.lastError ? ` · <span class="cxx-dn">${esc(e.lastError)}</span>` : ''}</span> · <span${tip('Rules are stored in trademax.alerts.coin.v1: mirrored to the TradeMax server, whose headless alert engine runs them 24/7. Telegram / WhatsApp / email channels and filters: Tools → Notifications (source “Coin alerts”).')}>${web ? '24/7 on the server alert engine' : 'Runs while the app is open (24/7 on the web server build)'} · sends via Notifications</span>`;
  }
}

function buildAlerts(body: HTMLElement): () => void {
  const v: AlertsView = { body, kind: 'priceAbove' };
  alertViews.add(v);
  body.innerHTML = `<div class="cxx-root"><div class="cxx-pk"></div><div class="cxx-formwrap">${alertForm(v)}</div>
<div class="cxx-cols"><div class="cxx-card"><div class="cxx-h">Rules</div><div class="cxx-rules"></div></div><div class="cxx-card"><div class="cxx-h">Fired <button class="cxx-mini" data-a="clear">Clear</button></div><div class="cxx-log"></div></div></div>
<div class="cxx-status cxx-engine"></div>${NFA}</div>`;
  enlarge(body, 1080, 720);
  const form = body.querySelector<HTMLElement>('.cxx-formwrap')!;
  const offPick = picker(body.querySelector<HTMLElement>('.cxx-pk')!, 'Token to alert on…', (p) => {
    v.pick = p;
    form.innerHTML = alertForm(v);
  });
  const e = getEngine();
  const offEng = e.onChange(() => renderAlerts(v));
  renderAlerts(v);
  const onClick = (ev: MouseEvent) => {
    const t = ev.target as HTMLElement;
    const del = t.closest<HTMLElement>('[data-del]')?.dataset.del;
    if (del) return e.remove(del);
    const op = t.closest<HTMLElement>('[data-open]')?.dataset.open;
    if (op) {
      const [c, a] = op.split('|');
      return openInDrawer(c, a);
    }
    const a = t.closest<HTMLElement>('[data-a]')?.dataset.a;
    if (a === 'clear') return e.clearLog();
    if (a === 'add' && v.pick) {
      const g = (k: string) => form.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-f=${k}]`)?.value;
      const value = Number(g('value') ?? 0);
      if ((v.kind === 'priceAbove' || v.kind === 'priceBelow' || v.kind === 'change' || v.kind === 'volSurge' || v.kind === 'liqDrop' || v.kind === 'imbalance') && !(value > 0)) return toast('Enter a threshold above 0.', 'warn');
      const r = e.add({ chainId: v.pick.chainId, address: v.pick.address, pairAddress: v.pick.pairAddress, symbol: v.pick.symbol, kind: v.kind, value, win: (g('win') as Win) || undefined, dir: (g('dir') as AlertRule['dir']) || undefined, param: g('param') ? Number(g('param')) : undefined, cooldownMin: Number(g('cool') ?? 30) });
      if (!r) toast('Rule limit reached (60).', 'warn');
      else void e.poll();
    }
  };
  const onChange = (ev: Event) => {
    const t = ev.target as HTMLInputElement;
    if (t.dataset.f === 'kind') {
      v.kind = t.value as RuleKind;
      form.innerHTML = alertForm(v);
    } else if (t.dataset.en) e.update(t.dataset.en, { enabled: t.checked });
  };
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);
  const iv = window.setInterval(() => renderAlerts(v), 15_000);
  return () => {
    offPick();
    offEng();
    clearInterval(iv);
    alertViews.delete(v);
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
  };
}

// ── 2. Launch check ────────────────────────────────────────────────────────

type LaunchRes = LaunchReport & { errors: Record<string, string> };
const VERD: Record<LaunchReport['verdict'], [string, string]> = { fair: ['Fair launch', 'cxx-good'], mixed: ['Mixed', 'cxx-mid'], unfair: ['Unfair / sniped', 'cxx-bad'], unknown: ['Not enough data', 'cxx-unk'] };

function launchHtml(p: TokenPair, r: LaunchRes): string {
  const [vt, vc] = VERD[r.verdict];
  const e = r.early;
  const pc = (x: number | undefined) => (x === undefined ? '—' : `${x.toFixed(x < 10 ? 2 : 1)}%`);
  const errs = Object.entries(r.errors);
  return `<div class="cxx-head">${icon(p, 30)}<div class="cxx-grow"><b>${esc(p.name)}</b> <span class="cxx-mut">${esc(p.symbol)}</span><br><span class="cxx-chain">${esc(chainOf(p.chainId).label)}</span> <span class="cxx-mut">${esc(p.dexId)} · ${ageTxt(p)} old · pool <code>${esc(short(p.pairAddress))}</code></span> <button class="cxx-mini" data-open="${esc(p.chainId)}|${esc(p.address)}">Open in drawer</button></div>
<div class="cxx-score ${vc}"${tip('Launch fairness 0–100: starts at 100, each finding below adds or takes points. An estimate from public data.')}><small>Launch fairness</small><b>${r.score}</b><span>${vt}</span></div>
<div class="cxx-conf"${tip('high = trades reach the launch and dev / insider data exist; medium = one of them; low = neither')}>Confidence<br><b>${r.confidence}</b></div></div>
<div class="cxx-cov ${r.coverage.reachesLaunch ? 'ok' : 'warn'}">${r.coverage.reachesLaunch ? '✔' : '⚠'} ${esc(r.coverage.note)}</div>
${
  e
    ? `<div class="cxx-stats">${stat(`Bought in first ${r.window.minutes} min`, pc(e.boughtPct), 'Share of total supply net-acquired in the early window: each wallet’s buys minus its sells inside the window (GeckoTerminal trades).')}${stat(`First ${r.window.blocks} blocks / slots`, pc(e.firstBlocks.boughtPct), `Share of supply bought in the first ${r.window.blocks} blocks (EVM) or slots (Solana) after the first trade: the sniper window.`)}${stat('First-block wallets', String(e.firstBlocks.wallets), 'Distinct wallets that bought in the first blocks / slots.')}${stat('Early wallets', String(e.wallets), `Distinct wallets that bought in the first ${r.window.minutes} min.`)}${stat('Early buy volume', usd(e.usd), 'USD value of the early-window buys.')}${stat('Early buyers sold', pc(e.soldPct), 'Share of the early buyers’ tokens that they sold again within the trade sample (estimate).')}${stat('Same-block bundles', String(r.bundles.length), 'Blocks / slots where 3+ different wallets bought together.')}${r.uniformSizes ? stat('Buy-size spread', `${(r.uniformSizes.cv * 100).toFixed(0)}%`, 'Spread (coefficient of variation) of the largest early buyers’ amounts. Below ~12% = near-identical, scripted buys.') : ''}</div>`
    : ''
}
<div class="cxx-stats">${stat('Dev holds', pc(r.dev.holdPct), `Creator wallet’s share of supply now (${r.dev.source ?? 'no provider'}).`)}${stat('Dev sells', String(r.dev.sells.length), 'Sells by the creator wallet in the trade sample.')}${stat('Dev sold', usd(r.dev.soldUsd), 'USD value of those sells.')}${r.insiders ? `${stat('Insider networks hold', pc(r.insiders.insiderHoldPct), 'RugCheck graph: wallet clusters linked by transfers / funding, share of supply they hold now.')}${stat('Insider wallets', r.insiders.insiderWallets !== undefined ? String(r.insiders.insiderWallets) : '—', 'Wallets RugCheck’s insider graph flagged.')}${stat('Creator’s other tokens', String(r.insiders.creatorTokens ?? 0), 'Other tokens this creator launched (RugCheck). Many = serial deployer.')}` : ''}</div>
<div class="cxx-sub">Why this score</div>${partsHtml(r.parts)}
${
  e?.top.length
    ? `<div class="cxx-sub">Largest early buyers</div><table class="cxx-t"><thead><tr><th>Wallet</th><th${tip('Share of supply bought in the early window')}>Bought</th><th${tip('Sold again in the trade sample, share of what they bought')}>Sold</th><th>Buys</th><th${tip('Seconds after the first trade')}>First buy</th></tr></thead><tbody>${e.top
        .map((b) => {
          const ex = explorerUrl(p.chainId, b.wallet)?.replace('/token/', '/account/').replace('/coin/', '/account/');
          const t0 = r.coverage.oldest ?? b.firstTs;
          return `<tr><td>${ex ? `<a class="cxx-lnk" href="${esc(ex)}" target="_blank" rel="noopener noreferrer">${esc(short(b.wallet))}</a>` : esc(short(b.wallet))}${r.dev.creator && b.wallet.toLowerCase() === r.dev.creator.toLowerCase() ? ' <span class="cxx-tag">dev</span>' : ''}</td><td>${pc(b.boughtPct)}</td><td>${b.bought > 0 ? `${Math.min(100, (b.sold / b.bought) * 100).toFixed(0)}%` : '—'}</td><td>${b.buys}</td><td>+${Math.round((b.firstTs - t0) / 1000)}s</td></tr>`;
        })
        .join('')}</tbody></table>`
    : ''
}
${r.bundles.length ? `<div class="cxx-sub">Same-block buys</div><table class="cxx-t"><thead><tr><th>Block / slot</th><th>Wallets</th><th>Buys</th><th>Supply</th><th>USD</th></tr></thead><tbody>${r.bundles.map((b) => `<tr><td>${b.block}</td><td>${b.wallets}</td><td>${b.buys}</td><td>${pc(b.boughtPct)}</td><td>${usd(b.usd)}</td></tr>`).join('')}</tbody></table>` : ''}
${r.dev.sells.length ? `<div class="cxx-sub">Dev sells</div><table class="cxx-t"><tbody>${r.dev.sells.map((s) => `<tr><td>${esc(new Date(s.ts).toLocaleString())}</td><td>${usd(s.usd)}</td><td class="cxx-mut">${esc(short(s.tx))}</td></tr>`).join('')}</tbody></table>` : ''}
${r.insiders?.networks.length ? `<div class="cxx-sub">Insider networks (RugCheck)</div><table class="cxx-t"><thead><tr><th>Network</th><th>Wallets</th><th>Holds</th><th${tip('Share of what the network received that it no longer holds')}>Sold</th></tr></thead><tbody>${r.insiders.networks.slice(0, 10).map((n) => `<tr><td>${esc(n.id)}</td><td>${n.wallets}</td><td>${pc(n.holdPct)}</td><td>${n.soldPct.toFixed(0)}%</td></tr>`).join('')}</tbody></table>` : ''}
${r.notes.length ? `<ul class="cxx-notes">${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
${errs.length ? `<div class="cxx-mut">Unavailable: ${errs.map(([k, m]) => `${esc(k)} (${esc(m)})`).join(' · ')}</div>` : ''}
<div class="cxx-mut">Sources: GeckoTerminal trades${p.chainId === 'solana' ? ', RugCheck report' : ', GoPlus creator data'}${r.insiders?.launchpad ? ` · launchpad ${esc(r.insiders.launchpad)}` : ''}. <a class="cxx-lnk" href="${esc(dexscreenerUrl(p.chainId, p.pairAddress))}" target="_blank" rel="noopener noreferrer">DexScreener ↗</a></div>`;
}

const launchViews = new Set<{ run: (p: TokenPair) => void }>();

function buildLaunch(body: HTMLElement): () => void {
  body.innerHTML = `<div class="cxx-root"><div class="cxx-pk"></div><div class="cxx-bar cxx-thin"><label${tip('Early window used for "bought in the first N minutes"')}>First <input type="number" min="1" max="60" data-l="min" value="5" style="width:52px"> min</label><label${tip('Blocks (EVM) or slots (Solana) counted as the sniper window')}>First <input type="number" min="1" max="20" data-l="blk" value="3" style="width:52px"> blocks / slots</label></div><div class="cxx-out"><div class="cxx-mut cxx-pad">Search a token to check its launch: snipers, same-block bundles, dev holdings and sells, insider networks.</div></div>${NFA}</div>`;
  enlarge(body, 980, 780);
  const out = body.querySelector<HTMLElement>('.cxx-out')!;
  let cur: TokenPair | undefined;
  let gen = 0;
  const run = async (p: TokenPair) => {
    cur = p;
    const g = ++gen;
    out.innerHTML = `<div class="cxx-pad"><i class="cxx-spin"></i>Reading ${esc(p.symbol)}'s trades and creator data…</div>`;
    const n = (k: string, d: number) => Number(body.querySelector<HTMLInputElement>(`[data-l=${k}]`)?.value) || d;
    try {
      const r = await launchCheck(p, { minutes: n('min', 5), blocks: n('blk', 3) });
      if (g === gen) out.innerHTML = launchHtml(p, r);
    } catch (e) {
      if (g === gen) out.innerHTML = `<div class="cxx-pad cxx-dn">Launch check failed: ${esc(e instanceof Error ? e.message : String(e))}</div>`;
    }
  };
  const view = { run: (p: TokenPair) => void run(p) };
  launchViews.add(view);
  const offPick = picker(body.querySelector<HTMLElement>('.cxx-pk')!, 'Token to check…', (p) => void run(p));
  const onClick = (ev: MouseEvent) => {
    const op = (ev.target as HTMLElement).closest<HTMLElement>('[data-open]')?.dataset.open;
    if (op) {
      const [c, a] = op.split('|');
      openInDrawer(c, a);
    }
  };
  const onChange = (ev: Event) => {
    if ((ev.target as HTMLElement).dataset.l && cur) void run(cur);
  };
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);
  return () => {
    offPick();
    launchViews.delete(view);
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
  };
}

// ── 3. Market ──────────────────────────────────────────────────────────────

interface MarketData {
  majors?: Major[];
  sectors?: Sector[];
  trending?: TrendCoin[];
  activity?: Activity[];
  gas?: Gas[];
  errors: Record<string, string>;
  at: number;
}

const REG: Record<string, [string, string]> = { 'risk-on': ['Risk-on', 'cxx-good'], neutral: ['Neutral', 'cxx-mid'], 'risk-off': ['Risk-off', 'cxx-bad'], unknown: ['No data', 'cxx-unk'] };

function marketHtml(d: MarketData): string {
  const rg = regime({ majors: d.majors ?? [], sectors: d.sectors ?? [], trending: d.trending, activity: d.activity });
  const [rt, rc] = REG[rg.read];
  const maxMcap = Math.max(1, ...(d.sectors ?? []).map((s) => s.mcap ?? 0));
  const gasCell = (g: Gas) =>
    g.error
      ? `<span class="cxx-dn"${tip(g.error)}>unavailable</span>`
      : g.gwei !== undefined
        ? `<b>${g.gwei < 0.1 ? g.gwei.toFixed(4) : g.gwei < 10 ? g.gwei.toFixed(2) : g.gwei.toFixed(0)}</b> gwei`
        : g.medianMicro !== undefined
          ? `<span${tip('getRecentPrioritizationFees for wrapped-SOL (DEX) transactions: per recent slot (~150) the lowest priority fee that landed, micro-lamports per compute unit. Median / p75 / max of those floors, and the share of slots where even the cheapest swap paid a fee. Busy = higher floors.')}><b>${Math.round(g.medianMicro).toLocaleString()}</b> µL/CU floor median · p75 ${Math.round(g.p75Micro ?? 0).toLocaleString()} · max ${Math.round(g.maxMicro ?? 0).toLocaleString()} · ${(g.paidShare ?? 0).toFixed(0)}% of slots paid</span>`
          : '—';
  const errs = Object.entries(d.errors);
  return `<div class="cxx-regime ${rc}"><div${tip('Sum of the points below: ≥ +3 risk-on, ≤ −3 risk-off. A simple, transparent read of the backdrop — not a forecast.')}><small>Meme-market regime</small><b>${rt}</b><span>score ${rg.score > 0 ? '+' : ''}${rg.score}</span></div>${partsHtml(rg.parts)}</div>
<div class="cxx-sub">Majors</div><div class="cxx-stats">${(d.majors ?? []).map((m) => `<div class="cxx-stat"${tip(`${m.id}: CoinGecko price, 24 h and 7 d change`)}><small>${esc(m.symbol)}</small><b>${price(m.price)}</b><span>${pct(m.chg24)} <small class="cxx-mut">1d</small> · ${pct(m.chg7d)} <small class="cxx-mut">7d</small></span></div>`).join('') || '<span class="cxx-mut">—</span>'}</div>
<div class="cxx-cols"><div class="cxx-card"><div class="cxx-h"${tip('CoinGecko categories: market cap, 24 h market-cap change, 24 h volume')}>Meme sector heat</div><table class="cxx-t"><thead><tr><th>Category</th><th>Mcap</th><th>24h</th><th>Vol 24h</th></tr></thead><tbody>${(d.sectors ?? [])
    .map((s) => `<tr${tip(s.top.length ? `Largest: ${s.top.join(', ')}` : s.name)}><td><span class="cxx-heat" style="width:${Math.max(3, ((s.mcap ?? 0) / maxMcap) * 60).toFixed(0)}px;background:${(s.chg24 ?? 0) >= 0 ? 'rgba(38,166,154,.55)' : 'rgba(239,83,80,.55)'}"></span>${esc(s.name)}</td><td>${usd(s.mcap)}</td><td>${pct(s.chg24)}</td><td>${usd(s.vol24)}</td></tr>`)
    .join('')}</tbody></table></div>
<div class="cxx-card"><div class="cxx-h"${tip('CoinGecko trending searches (last 24 h)')}>Trending searches</div>${(d.trending ?? [])
    .map((t, i) => `<div class="cxx-trend"><em>${i + 1}</em>${t.thumb && /^https:\/\//.test(t.thumb) ? `<img src="${esc(t.thumb)}" width="16" height="16" alt="" referrerpolicy="no-referrer">` : ''}<b>${esc(t.symbol)}</b><span class="cxx-mut">${esc(t.name.slice(0, 22))}${t.rank ? ` · #${t.rank}` : ''}</span><span>${pct(t.chg24)}</span></div>`)
    .join('')}</div></div>
<div class="cxx-cols"><div class="cxx-card"><div class="cxx-h"${tip('GeckoTerminal: new pools per hour, estimated from the creation times of the latest 20 pools')}>New pools / hour (estimate)</div><table class="cxx-t"><tbody>${(d.activity ?? [])
    .map((a) => `<tr><td>${esc(a.label)}</td><td>${a.error ? `<span class="cxx-dn"${tip(a.error)}>unavailable</span>` : a.perHour !== undefined ? `<b>${Math.round(a.perHour).toLocaleString()}</b>` : '—'}</td><td class="cxx-mut">${a.spanMin !== undefined ? `${a.sample} pools in ${a.spanMin < 1 ? '<1' : Math.round(a.spanMin)} min` : ''}</td></tr>`)
    .join('')}</tbody></table></div>
<div class="cxx-card"><div class="cxx-h"${tip('EVM: eth_gasPrice on public RPCs. Solana: getRecentPrioritizationFees.')}>Gas / priority fee</div><table class="cxx-t"><tbody>${(d.gas ?? []).map((g) => `<tr><td>${esc(g.label)}</td><td>${gasCell(g)}</td></tr>`).join('')}</tbody></table></div></div>
${errs.length ? `<div class="cxx-mut">Unavailable: ${errs.map(([k, m]) => `${esc(k)} (${esc(m)})`).join(' · ')}</div>` : ''}
<div class="cxx-mut">Sources: CoinGecko (markets, categories, trending), GeckoTerminal (new pools), public RPCs. Updated ${ago(d.at)}.</div>`;
}

function buildMarket(body: HTMLElement): () => void {
  body.innerHTML = `<div class="cxx-root"><div class="cxx-bar cxx-thin"><b>Market context</b><button class="cxx-go" data-a="refresh">Refresh</button><span class="cxx-status"></span></div><div class="cxx-out"><div class="cxx-pad"><i class="cxx-spin"></i>Loading…</div></div>${NFA}</div>`;
  enlarge(body, 1000, 820);
  const out = body.querySelector<HTMLElement>('.cxx-out')!;
  const st = body.querySelector<HTMLElement>('.cxx-status')!;
  let busy = false;
  const load = async () => {
    if (busy) return;
    busy = true;
    st.innerHTML = '<i class="cxx-spin"></i>Updating…';
    const d: MarketData = { errors: {}, at: Date.now() };
    const job = async <T>(name: string, f: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await f();
      } catch (e) {
        d.errors[name] = e instanceof Error ? e.message : String(e);
        return undefined;
      }
    };
    const paint = () => {
      if (body.isConnected) out.innerHTML = marketHtml(d);
    };
    // CoinGecko first (fast), then the slower GeckoTerminal / RPC rows.
    [d.majors, d.sectors, d.trending] = await Promise.all([job('CoinGecko markets', fetchMajors), job('CoinGecko categories', fetchSectors), job('CoinGecko trending', fetchTrending)]);
    paint();
    [d.gas, d.activity] = await Promise.all([job('Gas', fetchGas), job('GeckoTerminal', fetchActivity)]);
    d.at = Date.now();
    paint();
    st.textContent = '';
    busy = false;
  };
  void load();
  const iv = window.setInterval(() => void load(), 3 * 60_000);
  const onClick = (ev: MouseEvent) => {
    if ((ev.target as HTMLElement).closest('[data-a=refresh]')) void load();
  };
  body.addEventListener('click', onClick);
  return () => {
    clearInterval(iv);
    body.removeEventListener('click', onClick);
  };
}

// ── 4. Compare ─────────────────────────────────────────────────────────────

interface CmpItem {
  pair: TokenPair;
  holders?: number;
  safety?: { score: number; verdict: string };
  momentum: number;
  hold?: number;
  social: number;
  scanning: boolean;
}
const cmp: CmpItem[] = [];
const cmpViews = new Set<() => void>();
const MAX_CMP = 4;

async function addCompare(p: TokenPair): Promise<void> {
  if (cmp.some((c) => c.pair.chainId === p.chainId && c.pair.address.toLowerCase() === p.address.toLowerCase())) return;
  if (cmp.length >= MAX_CMP) cmp.shift();
  const social = socialScore(p);
  const it: CmpItem = { pair: p, momentum: momentumScore(p).score, social: social.score, scanning: true };
  cmp.push(it);
  cmpViews.forEach((f) => f());
  try {
    const s = await deepScan(p, scanOpts());
    const safety = safetyScore({ pair: p, sec: s.security, code: s.code, evm: !!chainOf(p.chainId).evm });
    it.safety = { score: safety.score, verdict: safety.verdict };
    it.holders = s.security.holderCount;
    it.hold = holdScore(p, safety, social, s.security).score;
  } catch {
    /* shown as — */
  }
  it.scanning = false;
  cmpViews.forEach((f) => f());
}

function compareRows(items: CmpItem[]): CompareRow[] {
  const P = items.map((i) => i.pair);
  const tx = (p: TokenPair) => p.buys.h24 + p.sells.h24;
  const n0 = (v: number) => v.toLocaleString();
  const soc = (p: TokenPair) => {
    const s = socialsOf(p);
    return [s.website, s.x, s.telegram, s.discord].filter(Boolean).length + s.other.length;
  };
  const vals = (f: (i: CmpItem) => number | undefined) => items.map(f);
  return [
    compareRow('price', 'Price', 'USD price (DexScreener)', 'none', vals((i) => i.pair.priceUsd), (v) => price(v)),
    compareRow('liq', 'Liquidity', 'Pool liquidity, USD. Deeper = less price impact and harder to rug.', 'max', vals((i) => i.pair.liquidityUsd), usd),
    compareRow('fdv', 'FDV', 'Fully diluted valuation. Lower leaves more room, but is not better by itself.', 'none', vals((i) => i.pair.fdv || i.pair.mcap), usd),
    compareRow('fdvliq', 'FDV / liquidity', 'Valuation per dollar of liquidity. Lower = valuation better backed by the pool.', 'min', vals((i) => (i.pair.liquidityUsd > 0 ? (i.pair.fdv || i.pair.mcap) / i.pair.liquidityUsd : undefined)), (v) => `${v.toFixed(1)}×`),
    compareRow('vol', 'Volume 24h', '24 h trading volume, USD', 'max', vals((i) => i.pair.vol.h24), usd),
    compareRow('turn', 'Turnover', '24 h volume ÷ liquidity. Activity relative to depth (very high can mean churn).', 'max', vals((i) => (i.pair.liquidityUsd > 0 ? i.pair.vol.h24 / i.pair.liquidityUsd : undefined)), (v) => `${v.toFixed(1)}×`),
    compareRow('tx', 'Txns 24h', '24 h buys + sells', 'max', vals((i) => tx(i.pair)), n0),
    compareRow('buy', 'Buy share 24h', 'Buys ÷ all transactions in 24 h', 'max', vals((i) => (tx(i.pair) ? (i.pair.buys.h24 / tx(i.pair)) * 100 : undefined)), (v) => `${v.toFixed(0)}%`),
    compareRow('h1', 'Change 1h', 'Price change in 1 h', 'max', vals((i) => i.pair.chg.h1), (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}%`),
    compareRow('h24', 'Change 24h', 'Price change in 24 h', 'max', vals((i) => i.pair.chg.h24), (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}%`),
    compareRow('holders', 'Holders', 'Holder count (security providers)', 'max', vals((i) => i.holders), n0),
    compareRow('safety', 'Safety', 'Safety score 0–100 with hard gates (deep scan)', 'max', vals((i) => i.safety?.score), (v) => String(v)),
    compareRow('mom', 'Momentum', 'Momentum score 0–100 (turnover, buy pressure, multi-window trend, depth, activity)', 'max', vals((i) => i.momentum), (v) => String(v)),
    compareRow('hold', 'Hold', 'Hold score 0–100 (age, depth, FDV / liquidity, steadiness, socials, holders, safety)', 'max', vals((i) => i.hold), (v) => String(v)),
    compareRow('social', 'Social', 'Social presence 0–100', 'max', vals((i) => i.social), (v) => String(v)),
    compareRow('age', 'Age', 'Pair age. Older = more history (not safety by itself).', 'max', vals((i) => (Number.isFinite(ageDays(i.pair)) ? ageDays(i.pair) : undefined)), (v) => (v < 1 ? `${Math.max(1, Math.round(v * 24))}h` : `${Math.round(v)}d`)),
    compareRow('links', 'Socials', 'Website, X, Telegram, Discord and other links listed', 'max', vals((i) => soc(i.pair)), n0),
  ].map((r) => (r.key === 'price' ? { ...r, text: P.map((p) => price(p.priceUsd)) } : r));
}

function buildCompare(body: HTMLElement): () => void {
  body.innerHTML = `<div class="cxx-root"><div class="cxx-pk"></div><div class="cxx-out"></div>${NFA}</div>`;
  enlarge(body, 1040, 760);
  const out = body.querySelector<HTMLElement>('.cxx-out')!;
  const render = () => {
    if (!cmp.length) {
      out.innerHTML = '<div class="cxx-mut cxx-pad">Add 2–4 tokens to compare them side by side. The best value per row is highlighted.</div>';
      return;
    }
    const rows = compareRows(cmp);
    const sv: Record<string, string> = { safe: 'cxx-good', caution: 'cxx-mid', danger: 'cxx-bad', honeypot: 'cxx-bad', unknown: 'cxx-unk' };
    out.innerHTML = `<table class="cxx-t cxx-cmp"><thead><tr><th></th>${cmp.map((c, i) => `<th>${icon(c.pair, 20)} <button class="cxx-link" data-open="${esc(c.pair.chainId)}|${esc(c.pair.address)}"><b>${esc(c.pair.symbol)}</b></button><br><span class="cxx-chain">${esc(chainOf(c.pair.chainId).label)}</span> ${c.scanning ? '<i class="cxx-spin"></i>' : c.safety ? `<span class="cxx-pill ${sv[c.safety.verdict] ?? 'cxx-unk'}">${esc(c.safety.verdict)}</span>` : ''} <button class="cxx-mini" data-rm="${i}"${tip('Remove')}>✕</button></th>`).join('')}</tr></thead><tbody>${rows
      .map((r) => `<tr><td${tip(`${r.help}${r.better === 'max' ? ' · higher is highlighted' : r.better === 'min' ? ' · lower is highlighted' : ' · no “best”'}`)}>${esc(r.label)}</td>${r.text.map((t, i) => `<td class="${r.best === i ? 'cxx-best' : ''}">${t}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>${cmp.length < 2 ? '<div class="cxx-mut cxx-pad">Add at least one more token.</div>' : ''}`;
  };
  cmpViews.add(render);
  render();
  const offPick = picker(body.querySelector<HTMLElement>('.cxx-pk')!, `Add a token (max ${MAX_CMP})…`, (p) => void addCompare(p));
  const onClick = (ev: MouseEvent) => {
    const t = ev.target as HTMLElement;
    const rm = t.closest<HTMLElement>('[data-rm]')?.dataset.rm;
    if (rm !== undefined) {
      cmp.splice(Number(rm), 1);
      return render();
    }
    const op = t.closest<HTMLElement>('[data-open]')?.dataset.open;
    if (op) {
      const [c, a] = op.split('|');
      openInDrawer(c, a);
    }
  };
  body.addEventListener('click', onClick);
  return () => {
    offPick();
    cmpViews.delete(render);
    body.removeEventListener('click', onClick);
  };
}

// ── 5. Calculator ──────────────────────────────────────────────────────────

const CALC_KEY = 'trademax.coin.calc.v1';
type CalcCfg = Required<Omit<SizeInput, 'target' | 'liquidityUsd'>> & { target: number; liquidityUsd: number };
const CALC_DEF: CalcCfg = { account: 1000, riskPct: 2, entry: 0, stop: 0, target: 0, buyTaxPct: 0, sellTaxPct: 0, slipPct: 1, feesUsd: 0.5, liquidityUsd: 0 };
const CALC_FIELDS: Array<[keyof CalcCfg, string, string]> = [
  ['account', 'Account ($)', 'Money available for trading'],
  ['riskPct', 'Risk (%)', 'Share of the account you accept losing if the stop is hit'],
  ['entry', 'Entry ($)', 'Planned buy price'],
  ['stop', 'Stop ($)', 'Price at which you sell to cut the loss'],
  ['target', 'Target ($)', 'Optional take-profit price for the P/L line'],
  ['buyTaxPct', 'Buy tax (%)', 'Token buy tax (security scan)'],
  ['sellTaxPct', 'Sell tax (%)', 'Token sell tax (security scan)'],
  ['slipPct', 'Slippage (%)', 'Slippage per side (buy and sell)'],
  ['feesUsd', 'Fees ($)', 'Network + DEX fees for the round trip'],
  ['liquidityUsd', 'Pool liquidity ($)', 'For the price-impact estimate (both sides of the pool)'],
];

function buildCalc(body: HTMLElement): () => void {
  let c: CalcCfg = { ...CALC_DEF };
  try {
    c = { ...CALC_DEF, ...(JSON.parse(localStorage.getItem(CALC_KEY) ?? '{}') as Partial<CalcCfg>) };
  } catch {
    /* defaults */
  }
  body.innerHTML = `<div class="cxx-root"><div class="cxx-pk"></div><div class="cxx-pickline cxx-mut">Optional: pick a token to fill entry, liquidity and taxes.</div>
<div class="cxx-calc">${CALC_FIELDS.map(([k, l, h]) => `<label${tip(h)}><small>${esc(l)}</small><input type="number" step="any" min="0" data-c="${k}" value="${c[k] ? esc(c[k] >= 1 ? +c[k].toFixed(6) : +c[k].toPrecision(6)) : ''}"></label>`).join('')}</div>
<div class="cxx-out"></div>${NFA}</div>`;
  enlarge(body, 900, 720);
  const out = body.querySelector<HTMLElement>('.cxx-out')!;
  const line = body.querySelector<HTMLElement>('.cxx-pickline')!;
  const setField = (k: keyof CalcCfg, v: number) => {
    c[k] = v;
    const inp = body.querySelector<HTMLInputElement>(`[data-c=${k}]`);
    if (inp) inp.value = v ? String(v >= 1 ? +v.toFixed(6) : +v.toPrecision(6)) : '';
  };
  const render = () => {
    try {
      localStorage.setItem(CALC_KEY, JSON.stringify(c));
    } catch {
      /* full */
    }
    const r = positionSize({ ...c, target: c.target || undefined, liquidityUsd: c.liquidityUsd || undefined });
    if (!r.ok) {
      out.innerHTML = `<div class="cxx-pad cxx-mut">${esc(r.error)}</div>`;
      return;
    }
    const lvl: Record<string, string> = { ok: 'cxx-good', caution: 'cxx-mid', high: 'cxx-bad', extreme: 'cxx-bad' };
    out.innerHTML = `<div class="cxx-stats cxx-big">${stat('Position size', usd(r.sizeUsd), 'USD to spend so that a fill at the stop loses the risk budget, after taxes, slippage and fees.')}${stat('Tokens', r.tokens >= 1e6 ? `${(r.tokens / 1e6).toFixed(2)}M` : r.tokens.toLocaleString(undefined, { maximumFractionDigits: 2 }), 'Tokens received after buy tax and slippage.')}${stat('Max loss', `${usd(r.maxLossUsd)} (${r.maxLossPct.toFixed(2)}%)`, 'Loss if the stop fills at the stop price with your slippage. Gaps, failed sells or a rug can lose more — up to the whole position.')}${stat('Break-even move', `+${r.breakEvenPct.toFixed(2)}%`, `Price must rise to ${price(r.breakEvenPrice).replace(/<[^>]+>/g, '')} just to get the money back (taxes both ways, slippage, fees).`)}${stat('Stop distance', `−${r.stopPct.toFixed(2)}%`, 'Entry to stop, percent.')}${stat('Friction', `${r.frictionPct.toFixed(2)}%`, 'Share of a round trip lost to taxes and slippage at an unchanged price.')}${r.targetPnlUsd !== undefined ? stat('P/L at target', `<span class="${r.targetPnlUsd >= 0 ? 'cxx-up' : 'cxx-dn'}">${usd(r.targetPnlUsd)}</span>${r.targetR !== undefined ? ` · ${r.targetR.toFixed(1)}R` : ''}`, 'Net result if sold at the target after sell tax, slippage and fees; R = multiple of the max loss.') : ''}${r.impactBuyPct !== undefined ? `<div class="cxx-stat ${lvl[r.impactLevel ?? 'ok']}"${tip('Constant-product estimate with half the liquidity on the quote side. Real pools (concentrated liquidity, multiple pools, routers) differ.')}><small>Price impact (est.)</small><b>buy ${r.impactBuyPct.toFixed(2)}% · stop-sell ${(r.impactSellPct ?? 0).toFixed(2)}%</b><span class="cxx-mut">≤ 1%: ${usd(r.size1PctUsd)} · ≤ 3%: ${usd(r.size3PctUsd)}</span></div>` : ''}</div>
${r.warnings.length ? `<ul class="cxx-warn">${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}`;
  };
  render();
  const offPick = picker(body.querySelector<HTMLElement>('.cxx-pk')!, 'Token (optional)…', (p) => {
    setField('entry', p.priceUsd);
    if (!c.stop || c.stop >= p.priceUsd) setField('stop', p.priceUsd * 0.8);
    setField('liquidityUsd', Math.round(p.liquidityUsd));
    line.innerHTML = `${icon(p)} <b>${esc(p.symbol)}</b> <span class="cxx-chain">${esc(chainOf(p.chainId).label)}</span> price ${price(p.priceUsd)} · liq ${usd(p.liquidityUsd)} · <i class="cxx-spin"></i>reading taxes…`;
    render();
    void deepScan(p, scanOpts())
      .then((s) => {
        if (s.security.buyTax !== undefined) setField('buyTaxPct', +s.security.buyTax.toFixed(2));
        if (s.security.sellTax !== undefined) setField('sellTaxPct', +s.security.sellTax.toFixed(2));
        line.innerHTML = line.innerHTML.replace(/<i class="cxx-spin"><\/i>reading taxes…/, s.security.sellTax !== undefined || s.security.buyTax !== undefined ? `taxes from ${esc(s.security.sources.join(', '))}` : 'taxes not reported (0 assumed)');
        render();
      })
      .catch(() => {
        line.innerHTML = line.innerHTML.replace(/<i class="cxx-spin"><\/i>reading taxes…/, 'taxes unavailable');
      });
  });
  const onInput = (ev: Event) => {
    const t = ev.target as HTMLInputElement;
    const k = t.dataset.c as keyof CalcCfg | undefined;
    if (!k) return;
    c[k] = Math.max(0, Number(t.value) || 0);
    render();
  };
  body.addEventListener('input', onInput);
  return () => {
    offPick();
    body.removeEventListener('input', onInput);
  };
}

// ── Mount ──────────────────────────────────────────────────────────────────

let mounted = false;
export function mountCoinExtras(): void {
  if (mounted) return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const reg = (key: string, title: string, build: (b: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build } }));
  const open = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
  reg('coin-alerts', '🔔 Coin alerts — price, change, volume, liquidity, imbalance, safety, paid promotion (24/7)', buildAlerts);
  reg('coin-launch', '🎯 Launch check — snipers, bundles, dev and insiders, launch fairness', buildLaunch);
  reg('coin-market', '🌡 Market context — meme-market regime, sectors, trending, activity, gas', buildMarket);
  reg('coin-compare', '⚖ Compare tokens — side by side, best per row', buildCompare);
  reg('coin-calc', '🧮 Position size & P/L — risk, break-even, price impact', buildCalc);

  try {
    getOutbox().register([{ name: SOURCE, group: 'Coin' }]);
  } catch {
    /* outbox unavailable */
  }
  // The engine runs in every page (also the web server's headless 24/7 alert engine, which loads the mirrored rules);
  // the outbox decides which page actually sends.
  const e = getEngine();
  window.addEventListener('trademax:state', (ev) => {
    if ((ev as CustomEvent<{ keys?: string[] }>).detail?.keys?.includes(RULES_KEY)) e.reloadRules();
  });
  window.addEventListener('storage', (ev) => {
    if (ev.key === RULES_KEY) e.reloadRules();
  });
  void loadCoinKeys().finally(() => e.start());

  document.addEventListener('trademax:coin-alert-add', (ev) => {
    const d = (ev as CustomEvent<{ chainId?: string; address?: string; pairAddress?: string }>).detail;
    if (!d?.chainId || !d.address) return;
    open('coin-alerts');
    void pairOf(d.chainId, d.address, d.pairAddress).then((p) => {
      if (!p) return;
      for (const v of alertViews) {
        v.pick = p;
        const f = v.body.querySelector<HTMLElement>('.cxx-formwrap');
        if (f) f.innerHTML = alertForm(v);
      }
    });
  });
  document.addEventListener('trademax:coin-launch', (ev) => {
    const d = (ev as CustomEvent<{ chainId?: string; address?: string; pairAddress?: string }>).detail;
    if (!d?.chainId || !d.address) return;
    open('coin-launch');
    void pairOf(d.chainId, d.address, d.pairAddress).then((p) => p && launchViews.forEach((v) => v.run(p)));
  });
  document.addEventListener('trademax:coin-compare-add', (ev) => {
    const d = (ev as CustomEvent<{ chainId?: string; address?: string }>).detail;
    if (!d?.chainId || !d.address) return;
    open('coin-compare');
    void pairOf(d.chainId, d.address).then((p) => p && addCompare(p));
  });

  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  const ensure = () => {
    if (pane.querySelector('#cxGroup')) return;
    const grp = document.createElement('div');
    grp.className = 'rgroup';
    grp.id = 'cxGroup';
    grp.innerHTML = `<div class="rrow">
<button class="rbig" data-cx="coin-alerts" title="Per-token alerts: price level, % change, volume surge, liquidity drop, buy / sell imbalance, safety change, paid promotion — to Telegram / WhatsApp / email, 24/7 on the server"><span>🔔</span>Alerts</button>
<button class="rbig" data-cx="coin-launch" title="Launch forensics: snipers, same-block bundles, dev holdings and sells, insider networks, launch fairness score"><span>🎯</span>Launch check</button>
<button class="rbig" data-cx="coin-market" title="Meme-market regime: BTC / ETH / SOL trend, meme sector heat, trending, new pools per hour, gas"><span>🌡</span>Market</button>
<button class="rbig" data-cx="coin-compare" title="Compare 2–4 tokens side by side with the best value per row highlighted"><span>⚖</span>Compare</button>
<button class="rbig" data-cx="coin-calc" title="Position size from account and risk %, max loss, break-even move after taxes and slippage, price-impact warning"><span>🧮</span>Calculator</button>
</div><div class="rcap">Tools</div>`;
    grp.addEventListener('click', (ev) => {
      const k = (ev.target as HTMLElement).closest<HTMLElement>('[data-cx]')?.dataset.cx;
      if (k) open(k);
    });
    pane.append(grp);
  };
  ensure();
  // coinMount sets the pane's innerHTML when it mounts: put the group back.
  new MutationObserver(ensure).observe(pane, { childList: true });
}

/** Test / debug access. */
export const _coinAlertEngine = (): CoinAlertEngine => getEngine();

const CSS = `
.cxx-root{display:flex;flex-direction:column;gap:6px;height:100%;min-height:0;overflow:auto;font:12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:6px;box-sizing:border-box}
.cxx-bar,.cxx-form{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(10px)}
.cxx-thin{padding:4px 6px}
.cxx-root input,.cxx-root select{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:4px 7px;font:inherit}
.cxx-q{flex:1;min-width:220px}
.cxx-go{background:linear-gradient(135deg,#26a69a,#00897b);border:0;color:#fff;border-radius:8px;padding:5px 14px;font-weight:600;cursor:pointer}
.cxx-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);color:inherit;border-radius:6px;padding:1px 7px;cursor:pointer;font:inherit}
.cxx-link{background:none;border:0;color:inherit;padding:0;cursor:pointer;font:inherit}.cxx-link:hover b{text-decoration:underline}
.cxx-status{font-size:11px;opacity:.85}
.cxx-results{display:flex;flex-direction:column;gap:1px;max-height:240px;overflow:auto;border-radius:10px;border:1px solid rgba(255,255,255,.08);background:rgba(0,0,0,.15);padding:3px}
.cxx-li{display:flex;gap:8px;align-items:center;background:transparent;border:0;color:inherit;text-align:left;padding:4px 6px;border-radius:6px;cursor:pointer;font:inherit}.cxx-li:hover{background:rgba(255,255,255,.06)}.cxx-li .cxx-mut{flex:1}
.cxx-ico{border-radius:50%;object-fit:cover;flex:none;background:rgba(255,255,255,.08);vertical-align:middle}
.cxx-ico0{display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:10px}
.cxx-chain{font-size:10px;padding:0 5px;border-radius:6px;background:rgba(66,165,245,.15);color:#90caf9}
.cxx-mut{opacity:.6}.cxx-up{color:#26a69a}.cxx-dn{color:#ef5350}.cxx-pad{padding:8px}
.cxx-note{font-size:11px;color:#ffb74d;background:rgba(255,183,77,.08);border:1px solid rgba(255,183,77,.2);border-radius:7px;padding:3px 8px}
.cxx-pick{display:flex;gap:6px;align-items:center;width:100%}
.cxx-form label{display:inline-flex;gap:4px;align-items:center}
.cxx-help{width:100%;font-size:11px;opacity:.65}
.cxx-cols{display:grid;grid-template-columns:1fr 1fr;gap:6px;min-height:0}
.cxx-card{border-radius:10px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.08);padding:6px;min-width:0;overflow:auto}
.cxx-h{font-weight:600;margin-bottom:4px;display:flex;justify-content:space-between;align-items:center}
.cxx-sub{font-weight:600;margin:6px 0 2px;font-size:12px}
.cxx-t{width:100%;border-collapse:collapse}
.cxx-t th{text-align:left;font-size:11px;font-weight:600;padding:4px 5px;border-bottom:1px solid rgba(255,255,255,.1);background:rgba(22,26,32,.6)}
.cxx-t td{padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.05);vertical-align:top}
.cxx-cmp td:not(:first-child),.cxx-cmp th:not(:first-child){text-align:right}.cxx-cmp td:first-child{opacity:.75;cursor:help}
.cxx-best{background:rgba(38,166,154,.18);color:#80cbc4;font-weight:700;border-radius:4px}
.cxx-fired{padding:4px 6px;border-left:3px solid #42a5f5;margin:3px 0;background:rgba(255,255,255,.03);border-radius:0 6px 6px 0}
.cxx-l-warn{border-left-color:#ffb300}.cxx-l-danger{border-left-color:#ef5350}
.cxx-engine{padding:2px 4px}
.cxx-head{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:6px;border-radius:10px;background:linear-gradient(160deg,rgba(30,36,44,.8),rgba(18,22,28,.8));border:1px solid rgba(255,255,255,.08)}
.cxx-grow{flex:1;min-width:200px}
.cxx-score,.cxx-regime>div:first-child{display:flex;flex-direction:column;align-items:center;padding:6px 14px;border-radius:12px;border:1px solid;min-width:110px;cursor:help}
.cxx-score small,.cxx-regime small{font-size:10px;opacity:.75}.cxx-score b,.cxx-regime b{font-size:22px;line-height:1.1}.cxx-score span,.cxx-regime span{font-size:11px}
.cxx-conf{text-align:center;font-size:11px;opacity:.85;cursor:help}
.cxx-good{background:rgba(38,166,154,.14);border-color:rgba(38,166,154,.45);color:#80cbc4}
.cxx-mid{background:rgba(255,179,0,.12);border-color:rgba(255,179,0,.4);color:#ffca28}
.cxx-bad{background:rgba(239,83,80,.14);border-color:rgba(239,83,80,.45);color:#ef9a9a}
.cxx-unk{background:rgba(255,255,255,.05);border-color:rgba(255,255,255,.15);color:#bbb}
.cxx-pill{font-size:10px;padding:0 6px;border-radius:8px;border:1px solid}
.cxx-cov{padding:5px 8px;border-radius:8px;font-size:11.5px}.cxx-cov.ok{background:rgba(38,166,154,.1);color:#80cbc4}.cxx-cov.warn{background:rgba(255,179,0,.1);color:#ffcc80}
.cxx-stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:5px}
.cxx-big{grid-template-columns:repeat(auto-fill,minmax(170px,1fr))}.cxx-big .cxx-stat b{font-size:15px}
.cxx-stat{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06);border-radius:8px;padding:5px 7px;display:flex;flex-direction:column;cursor:help}.cxx-stat small{opacity:.6;font-size:10px}
.cxx-parts{width:100%;border-collapse:collapse}.cxx-parts td{padding:2px 5px;border-bottom:1px solid rgba(255,255,255,.05);vertical-align:top}.cxx-parts td:nth-child(2){text-align:right;width:36px;font-weight:600}
.cxx-regime{display:flex;gap:10px;align-items:flex-start;padding:6px;border-radius:10px;border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.03)}.cxx-regime.cxx-good,.cxx-regime.cxx-mid,.cxx-regime.cxx-bad,.cxx-regime.cxx-unk{color:inherit}.cxx-regime .cxx-parts{flex:1}
.cxx-regime.cxx-good>div:first-child{border-color:rgba(38,166,154,.5);color:#80cbc4}.cxx-regime.cxx-mid>div:first-child{border-color:rgba(255,179,0,.45);color:#ffca28}.cxx-regime.cxx-bad>div:first-child{border-color:rgba(239,83,80,.5);color:#ef9a9a}.cxx-regime.cxx-unk>div:first-child{border-color:rgba(255,255,255,.2)}
.cxx-heat{display:inline-block;height:6px;border-radius:3px;margin-right:6px;vertical-align:middle}
.cxx-trend{display:flex;gap:6px;align-items:center;padding:2px 0}.cxx-trend em{opacity:.5;font-style:normal;width:16px}.cxx-trend .cxx-mut{flex:1}.cxx-trend img{border-radius:50%}
.cxx-tag{font-size:9.5px;padding:0 5px;border-radius:6px;background:rgba(239,83,80,.2);color:#ef9a9a}
.cxx-lnk{color:#80cbc4;text-decoration:none}.cxx-lnk:hover{text-decoration:underline}
.cxx-notes,.cxx-warn{margin:4px 0 0 16px;padding:0}.cxx-warn{color:#ffcc80}
.cxx-calc{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px;padding:6px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08)}
.cxx-calc label{display:flex;flex-direction:column;gap:2px}.cxx-calc small{opacity:.65;font-size:10.5px}.cxx-calc input{width:100%;box-sizing:border-box}
.cxx-pickline{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:11.5px}
.cxx-spin{display:inline-block;width:9px;height:9px;border:2px solid rgba(255,255,255,.25);border-top-color:#26a69a;border-radius:50%;animation:cxspin .8s linear infinite;margin-right:4px;vertical-align:-1px}
@keyframes cxspin{to{transform:rotate(360deg)}}
.cxx-toasts{position:fixed;right:16px;bottom:16px;z-index:10000;display:flex;flex-direction:column;gap:6px;max-width:min(420px,calc(100vw - 32px))}
.cxx-toast{background:rgba(20,28,38,.96);color:#e6edf3;border:1px solid rgba(255,255,255,.12);border-left:4px solid #42a5f5;border-radius:8px;padding:8px 10px;font:12px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.45);backdrop-filter:blur(10px);cursor:pointer}
.cxx-t-warn{border-left-color:#ffb300}.cxx-t-danger{border-left-color:#ef5350}
@media (max-width:900px){.cxx-cols{grid-template-columns:1fr}}
`;
