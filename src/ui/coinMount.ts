/**
 * The Coin ribbon tab: a DEX / meme-coin scanner with a deep anti-honeypot scan.
 *  - Ribbon (Coin): Scanner, Trending, New pairs, Search, Token check, Watchlist, Settings — each opens a mini window.
 *  - Scanner window: chain filter (every chain DexScreener lists), mode (trending / new pairs / search / watchlist),
 *    min liquidity, safe-only, auto-refresh; two ranked lists (short-term trade candidates, longer-hold candidates);
 *    a sortable table with sparkline, safety badge and the four scores; a detail drawer with Overview, Security,
 *    Contract code, Holders / LP, Chart & technicals and Socials tabs, copy address and links (DexScreener, DEXTools,
 *    GeckoTerminal, explorer).
 *  - Token check window: paste any address or name → the same deep report.
 *  - Settings: optional DEXTools key (admin only on the web build), scan depth, refresh, live source status.
 * Logic lives in src/coin/* (pure, tested); data comes from keyless public APIs (src/coin/api.ts).
 * Screening scores, not financial advice. Nothing here trades, signs or connects a wallet.
 * Settings: localStorage `trademax.coin.v1`; watchlist `trademax.coin.watch.v1`.
 *
 * Usage (main.ts): mountCoin();
 */
import { cachedScan, deepScan, forgetScan, dexProfiles, dexSearch, dexTokens, gtOhlcv, gtPools, hostStatus, resolveTokens, scanKey, type DeepScan } from '../coin/api';
import { birdeyeUrl, CHAINS, chainOf, dexguruUrl, dexscreenerUrl, dextoolsUrl, explorerUrl, geckoterminalUrl, isEvmAddress, isSolanaAddress, poocoinUrl } from '../coin/chains';
import type { Finding } from '../coin/contractScan';
import { coinKey, dextoolsKey, loadCoinKeys, loadDextoolsKey, setCoinKey, type CoinKeyName } from '../coin/keys';
import { bestPairs, emptySecurity, WINS, type Candle, type Holder, type Security, type TokenPair, type TokenRef } from '../coin/parsers';
import {
  ageDays,
  ema,
  holdScore,
  momentumScore,
  pathFromChanges,
  safetyScore,
  screenLabel,
  shortlists,
  socialScore,
  socialsOf,
  technicals,
  type Part,
  type Scored,
  type Technicals,
  type Verdict,
} from '../coin/scoring';

// ── Settings / storage ─────────────────────────────────────────────────────

type Mode = 'trending' | 'new' | 'search' | 'watchlist';
interface Cfg {
  mode: Mode;
  chain: string;
  q: string;
  minLiq: number;
  safeOnly: boolean;
  auto: boolean;
  autoSec: number;
  deepN: number;
  dextoolsPlan: string;
  sortK: string;
  sortDir: 1 | -1;
}
const KEY = 'trademax.coin.v1';
const WKEY = 'trademax.coin.watch.v1';
const DEF: Cfg = { mode: 'trending', chain: '', q: '', minLiq: 5000, safeOnly: false, auto: false, autoSec: 90, deepN: 24, dextoolsPlan: 'trial', sortK: 'vol', sortDir: -1 };
const cfg: Cfg = (() => {
  try {
    return { ...DEF, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Cfg>) };
  } catch {
    return { ...DEF };
  }
})();
const saveCfg = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(cfg));
  } catch {
    /* full */
  }
};
interface WItem {
  chainId: string;
  address: string;
  symbol: string;
  added: number;
}
let watch: WItem[] = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(WKEY) ?? '[]') as WItem[];
    return Array.isArray(v) ? v.filter((x) => x && typeof x.chainId === 'string' && typeof x.address === 'string') : [];
  } catch {
    return [];
  }
})();
const saveWatch = () => {
  try {
    localStorage.setItem(WKEY, JSON.stringify(watch));
  } catch {
    /* full */
  }
};
const inWatch = (chainId: string, address: string) => watch.some((w) => w.chainId === chainId && w.address.toLowerCase() === address.toLowerCase());
function toggleWatch(p: TokenPair) {
  if (inWatch(p.chainId, p.address)) watch = watch.filter((w) => !(w.chainId === p.chainId && w.address.toLowerCase() === p.address.toLowerCase()));
  else watch.push({ chainId: p.chainId, address: p.address, symbol: p.symbol, added: Date.now() });
  saveWatch();
}

// ── Row store ──────────────────────────────────────────────────────────────

interface Row {
  key: string;
  pair: TokenPair;
  scan?: DeepScan;
  scanning?: boolean;
  scanErr?: string;
  tech?: Technicals;
  candles?: Candle[];
  candlesTf?: string;
  ver: number;
  scored?: Scored;
  scoredVer?: number;
}
const rows = new Map<string, Row>();
let order: string[] = []; // the current result set
let status = '';
let loading = false;

function upsert(p: TokenPair): Row {
  const key = scanKey(p.chainId, p.address);
  const r = rows.get(key);
  if (r) {
    r.pair = { ...p, websites: p.websites.length ? p.websites : r.pair.websites, socials: p.socials.length ? p.socials : r.pair.socials };
    r.ver++;
    return r;
  }
  const n: Row = { key, pair: p, ver: 0, scan: cachedScan(p.chainId, p.address) };
  rows.set(key, n);
  return n;
}

function scoredOf(r: Row): Scored {
  if (r.scored && r.scoredVer === r.ver) return r.scored;
  const sec = r.scan?.security;
  const evm = !!chainOf(r.pair.chainId).evm;
  const safety = safetyScore({ pair: r.pair, sec, code: r.scan?.code, evm });
  const momentum = momentumScore(r.pair, r.tech);
  const social = socialScore(r.pair);
  const hold = holdScore(r.pair, safety, social, sec, r.tech);
  r.scored = { pair: r.pair, safety, momentum, social, hold };
  r.scoredVer = r.ver;
  return r.scored;
}

// ── Deep-scan queue ────────────────────────────────────────────────────────

const queue: string[] = [];
let running = 0;
const CONC = 2;
function enqueue(key: string, front = false) {
  const r = rows.get(key);
  if (!r || r.scanning || (r.scan && Date.now() - r.scan.at < 5 * 60_000)) return;
  const i = queue.indexOf(key);
  if (i >= 0) queue.splice(i, 1);
  if (front) queue.unshift(key);
  else queue.push(key);
  pump();
}
function pump() {
  while (running < CONC && queue.length) {
    const key = queue.shift() as string;
    const r = rows.get(key);
    if (!r) continue;
    running++;
    r.scanning = true;
    r.ver++;
    schedule();
    deepScan(r.pair, { dextoolsKey: dextoolsKey(), dextoolsPlan: cfg.dextoolsPlan, birdeyeKey: coinKey('birdeyeKey'), bitqueryKey: coinKey('bitqueryKey') })
      .then((s) => {
        r.scan = s;
        r.scanErr = undefined;
      })
      .catch((e) => {
        r.scanErr = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        r.scanning = false;
        r.ver++;
        running--;
        schedule();
        pump();
      });
  }
}

async function loadTech(r: Row, tf = '1h'): Promise<void> {
  const [kind, agg] = TF[tf] ?? TF['1h'];
  try {
    const c = await gtOhlcv(r.pair.chainId, r.pair.pairAddress, kind, agg, tf === '1d' ? 120 : 200);
    r.candles = c;
    r.candlesTf = tf;
    if (tf === '1h') r.tech = technicals(c);
    else if (!r.tech) r.tech = technicals(c);
  } catch (e) {
    r.candles = [];
    r.candlesTf = tf;
    status = `Chart: ${e instanceof Error ? e.message : String(e)} (GeckoTerminal ~30 req/min)`;
  }
  r.ver++;
  schedule();
}
const TF: Record<string, ['minute' | 'hour' | 'day', number]> = { '5m': ['minute', 5], '15m': ['minute', 15], '1h': ['hour', 1], '4h': ['hour', 4], '1d': ['day', 1] };

// ── Loading results ────────────────────────────────────────────────────────

const matchChain = (c: string) => !cfg.chain || c === cfg.chain;

async function runScan(): Promise<void> {
  if (loading) return;
  loading = true;
  status = 'Scanning…';
  schedule();
  try {
    let pairs: TokenPair[] = [];
    const ch = cfg.chain || undefined;
    if (cfg.mode === 'trending') {
      const [top, latest, gt] = await Promise.allSettled([dexProfiles('boosts-top'), dexProfiles('boosts-latest'), gtPools('trending', ch)]);
      const refs = [...(top.status === 'fulfilled' ? top.value : []), ...(latest.status === 'fulfilled' ? latest.value : [])].filter((r) => matchChain(r.chainId));
      pairs = await resolveTokens(dedupeRefs(refs).slice(0, 90), gt.status === 'fulfilled' ? gt.value.filter((p) => matchChain(p.chainId)) : []);
    } else if (cfg.mode === 'new') {
      const [prof, gt] = await Promise.allSettled([dexProfiles('profiles'), gtPools('new', ch)]);
      const refs = (prof.status === 'fulfilled' ? prof.value : []).filter((r) => matchChain(r.chainId));
      pairs = await resolveTokens(dedupeRefs(refs).slice(0, 90), gt.status === 'fulfilled' ? gt.value.filter((p) => matchChain(p.chainId)) : []);
    } else if (cfg.mode === 'search') {
      if (!cfg.q.trim()) {
        status = 'Type a name, symbol or address to search.';
        order = [];
        return;
      }
      pairs = bestPairs(await dexSearch(cfg.q)).filter((p) => matchChain(p.chainId));
    } else {
      pairs = bestPairs(await dexTokens(watch)).filter((p) => matchChain(p.chainId));
      if (!watch.length) status = 'Watchlist is empty: star tokens (☆) to add them.';
    }
    const minLiq = cfg.mode === 'watchlist' || cfg.mode === 'search' ? 0 : cfg.minLiq;
    pairs = pairs.filter((p) => p.liquidityUsd >= minLiq).sort((a, b) => b.vol.h24 - a.vol.h24).slice(0, 100);
    order = pairs.map((p) => upsert(p).key);
    // Deep-scan the most active tokens first (rate-limit friendly), the rest on demand.
    for (const k of order.slice(0, cfg.deepN)) enqueue(k);
    const n = order.length;
    if (!status.startsWith('Watchlist')) status = n ? `${n} tokens · deep-scanning the top ${Math.min(n, cfg.deepN)} by volume` : 'No tokens matched (try another chain or a lower minimum liquidity).';
  } catch (e) {
    status = `Scan failed: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    loading = false;
    schedule();
  }
}

function dedupeRefs(refs: TokenRef[]): TokenRef[] {
  const m = new Map<string, TokenRef>();
  for (const r of refs) {
    const k = `${r.chainId}:${r.address.toLowerCase()}`;
    const o = m.get(k);
    if (!o) m.set(k, r);
    else if ((r.boost ?? 0) > (o.boost ?? 0)) m.set(k, { ...o, boost: r.boost });
  }
  return [...m.values()];
}

// ── Formatting ─────────────────────────────────────────────────────────────

const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);
const safeUrl = (u: string | undefined) => (u && /^https?:\/\//i.test(u) ? u : '');
const link = (u: string | undefined, text: string, cls = 'cn-lnk') => {
  const s = safeUrl(u);
  return s ? `<a class="${cls}" href="${esc(s)}" target="_blank" rel="noopener noreferrer">${text}</a>` : '';
};
function usd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}
function price(n: number): string {
  if (!(n > 0)) return '—';
  if (n >= 1) return `$${n.toLocaleString(undefined, { maximumFractionDigits: n >= 1000 ? 0 : 4 })}`;
  const z = Math.floor(-Math.log10(n));
  if (z >= 4) {
    const digits = (n * 10 ** (z + 3)).toFixed(0);
    return `$0.0<sub>${z}</sub>${digits}`;
  }
  return `$${n.toPrecision(4)}`;
}
const pct = (n: number) => (Number.isFinite(n) ? `<span class="${n > 0 ? 'cn-up' : n < 0 ? 'cn-dn' : ''}">${n > 0 ? '+' : ''}${Math.abs(n) >= 1000 ? n.toFixed(0) : n.toFixed(1)}%</span>` : '—');
function age(p: TokenPair): string {
  const d = ageDays(p);
  if (!Number.isFinite(d)) return '—';
  const m = d * 1440;
  if (m < 60) return `${Math.max(1, Math.round(m))}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  if (d < 60) return `${Math.round(d)}d`;
  if (d < 730) return `${Math.round(d / 30)}mo`;
  return `${(d / 365).toFixed(1)}y`;
}
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const VERDICT: Record<Verdict, [string, string]> = {
  safe: ['Safe', 'cn-safe'],
  caution: ['Caution', 'cn-caution'],
  danger: ['Danger', 'cn-danger'],
  honeypot: ['Honeypot', 'cn-honeypot'],
  unknown: ['Unscanned', 'cn-unknown'],
};
const badge = (r: Row, s: Scored) => {
  if (r.scanning && !r.scan) return '<span class="cn-badge cn-unknown"><i class="cn-spin"></i>Scanning</span>';
  const [t, c] = VERDICT[s.safety.verdict];
  return `<span class="cn-badge ${c}" title="${esc(s.safety.gates.join(' · ') || `Safety ${s.safety.score}/100`)}">${t}${s.safety.verdict !== 'unknown' ? ` <b>${s.safety.score}</b>` : ''}</span>`;
};
const bar = (v: number) => `<span class="cn-meter"><i style="width:${Math.max(0, Math.min(100, v))}%;background:${v >= 70 ? '#26a69a' : v >= 45 ? '#ffb300' : '#ef5350'}"></i><b>${Math.round(v)}</b></span>`;
function spark(p: TokenPair): string {
  const v = pathFromChanges(p);
  if (v.length < 2) return '';
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  const W = 70;
  const H = 20;
  const pts = v.map((x, i) => `${((i / (v.length - 1)) * W).toFixed(1)},${(H - 2 - ((x - lo) / (hi - lo || 1)) * (H - 4)).toFixed(1)}`).join(' ');
  const col = p.chg.h24 >= 0 ? '#26a69a' : '#ef5350';
  return `<svg class="cn-spark" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><polyline fill="none" stroke="${col}" stroke-width="1.5" points="${pts}"/></svg>`;
}
const icon = (p: TokenPair, size = 20) =>
  safeUrl(p.imageUrl) ? `<img class="cn-ico" src="${esc(p.imageUrl)}" width="${size}" height="${size}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="cn-ico cn-ico0" style="width:${size}px;height:${size}px">${esc(p.symbol.slice(0, 1))}</span>`;

// ── Views ──────────────────────────────────────────────────────────────────

interface View {
  body: HTMLElement;
  kind: 'scanner' | 'check';
  sel?: string;
  tab: string;
  tf: string;
  codeFile?: string;
  drawnVer?: string;
  checkMsg?: string;
}
const views = new Set<View>();
let raf = 0;
function schedule() {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    for (const v of views) paint(v);
  });
}

const MODES: Array<[Mode, string]> = [
  ['trending', '🔥 Trending'],
  ['new', '✨ New pairs'],
  ['search', '🔎 Search'],
  ['watchlist', '★ Watchlist'],
];
const chainOptions = (sel: string, all = 'All chains') => `<option value="">${all}</option>` + CHAINS.map((c) => `<option value="${c.id}"${c.id === sel ? ' selected' : ''}>${esc(c.label)}</option>`).join('');
const NOTE = '<div class="cn-note">⚠ Screening scores, not financial advice. Meme coins are high risk. Nothing here trades or connects a wallet.</div>';

function scannerShell(v: View) {
  v.body.innerHTML = `<div class="cn-root">
<div class="cn-bar">
  <div class="cn-seg">${MODES.map(([m, t]) => `<button data-mode="${m}" class="${cfg.mode === m ? 'on' : ''}">${t}</button>`).join('')}</div>
  <select data-k="chain" title="Chain">${chainOptions(cfg.chain)}</select>
  <input data-k="q" type="search" placeholder="Name, symbol or address…" value="${esc(cfg.q)}" spellcheck="false">
  <select data-k="minLiq" title="Minimum liquidity (trending / new)">${[0, 1000, 5000, 10000, 25000, 50000, 100000, 250000].map((n) => `<option value="${n}"${n === cfg.minLiq ? ' selected' : ''}>Liq ≥ ${n ? usd(n) : '$0'}</option>`).join('')}</select>
  <label class="cn-chk"><input type="checkbox" data-k="safeOnly"${cfg.safeOnly ? ' checked' : ''}>Safe only</label>
  <label class="cn-chk" title="Refresh every ${cfg.autoSec}s while this window is open"><input type="checkbox" data-k="auto"${cfg.auto ? ' checked' : ''}>Auto</label>
  <button class="cn-go" data-act="scan">Scan</button>
</div>
${NOTE}
<div class="cn-status"></div>
<div class="cn-lists"></div>
<div class="cn-main"><div class="cn-tablewrap"></div><div class="cn-drawer" hidden></div></div>
</div>`;
}

function checkShell(v: View) {
  v.body.innerHTML = `<div class="cn-root">
<div class="cn-bar">
  <input data-k="checkQ" type="search" placeholder="Token address (any chain) or name…" spellcheck="false" style="flex:1;min-width:260px">
  <select data-k="checkChain" title="Chain (optional: needed for brand-new tokens DexScreener does not list yet)">${chainOptions('', 'Auto-detect chain')}</select>
  <button class="cn-go" data-act="check">Deep check</button>
</div>
${NOTE}
<div class="cn-status"></div>
<div class="cn-main"><div class="cn-drawer cn-full" hidden></div></div>
</div>`;
}

const SORTS: Record<string, (s: Scored) => number | string> = {
  sym: (s) => s.pair.symbol.toLowerCase(),
  price: (s) => s.pair.priceUsd,
  m5: (s) => s.pair.chg.m5,
  h1: (s) => s.pair.chg.h1,
  h6: (s) => s.pair.chg.h6,
  h24: (s) => s.pair.chg.h24,
  liq: (s) => s.pair.liquidityUsd,
  vol: (s) => s.pair.vol.h24,
  fdv: (s) => s.pair.fdv || s.pair.mcap,
  tx: (s) => s.pair.buys.h24 + s.pair.sells.h24,
  age: (s) => -(s.pair.createdAt || 0),
  safety: (s) => (s.safety.verdict === 'unknown' ? -1 : s.safety.score),
  mom: (s) => s.momentum.score,
  hold: (s) => s.hold.score,
  social: (s) => s.social.score,
};

function paint(v: View) {
  if (!v.body.isConnected) return;
  const st = v.body.querySelector<HTMLElement>('.cn-status');
  if (v.kind === 'scanner') {
    const scored = order.map((k) => rows.get(k)).filter((r): r is Row => !!r).map((r) => ({ r, s: scoredOf(r) }));
    const lists = shortlists(scored.map((x) => x.s));
    const nScanned = scored.filter((x) => x.r.scan).length;
    if (st) st.innerHTML = `${loading ? '<i class="cn-spin"></i>' : ''}${esc(status)}${order.length ? ` · ${nScanned}/${order.length} deep-scanned${queue.length || running ? ` (${queue.length + running} queued)` : ''}` : ''} ${sourceDots()}`;
    const li = v.body.querySelector<HTMLElement>('.cn-lists');
    if (li) li.innerHTML = listCard('⚡ Short-term trade candidates', 'Safe verdict + strong momentum (turnover, buy pressure, aligned price change, trend).', lists.trade, (s) => s.momentum.score, 'Mom') + listCard('🛡 Longer-hold candidates', 'Safe + ≥ 7 days old, ≥ $50K liquidity, real socials, steadier growth.', lists.hold, (s) => s.hold.score, 'Hold');
    const tw = v.body.querySelector<HTMLElement>('.cn-tablewrap');
    if (tw) {
      let list = scored;
      if (cfg.safeOnly) list = list.filter((x) => x.s.safety.verdict === 'safe');
      const f = SORTS[cfg.sortK] ?? SORTS.vol;
      list = [...list].sort((a, b) => {
        const x = f(a.s);
        const y = f(b.s);
        return (typeof x === 'string' ? x.localeCompare(y as string) : (x as number) - (y as number)) * cfg.sortDir;
      });
      const th = (k: string, t: string, title = '') => `<th data-sort="${k}" class="${cfg.sortK === k ? (cfg.sortDir > 0 ? 'asc' : 'desc') : ''}"${title ? ` title="${esc(title)}"` : ''}>${t}</th>`;
      const scrollTop = tw.scrollTop;
      tw.innerHTML = list.length
        ? `<table class="cn-t"><thead><tr><th></th>${th('sym', 'Token')}${th('age', 'Age')}${th('price', 'Price')}${th('m5', '5m')}${th('h1', '1h')}${th('h6', '6h')}${th('h24', '24h')}<th>24h path</th>${th('liq', 'Liquidity')}${th('vol', 'Vol 24h')}${th('fdv', 'FDV')}${th('tx', 'Buys / sells', '24h transactions')}${th('safety', 'Safety', 'Safety score with hard gates (honeypot, taxes, owner powers, LP, holders, code)')}${th('mom', 'Momentum')}${th('hold', 'Hold')}${th('social', 'Social')}<th>Screen</th></tr></thead><tbody>${list
            .map(({ r, s }) => {
              const p = r.pair;
              const b = p.buys.h24;
              const se = p.sells.h24;
              return `<tr data-key="${esc(r.key)}" class="${v.sel === r.key ? 'sel' : ''}"><td><button class="cn-star${inWatch(p.chainId, p.address) ? ' on' : ''}" data-watch="${esc(r.key)}" title="Watchlist">${inWatch(p.chainId, p.address) ? '★' : '☆'}</button></td><td class="cn-tok">${icon(p)}<span><b>${esc(p.symbol)}</b> <small>${esc(p.name.slice(0, 22))}</small><br><span class="cn-chain">${esc(chainOf(p.chainId).label)}</span> <small class="cn-mut">${esc(p.dexId)}${p.boosts ? ` · ⚡${p.boosts}` : ''}</small></span></td><td>${age(p)}</td><td>${price(p.priceUsd)}</td><td>${pct(p.chg.m5)}</td><td>${pct(p.chg.h1)}</td><td>${pct(p.chg.h6)}</td><td>${pct(p.chg.h24)}</td><td>${spark(p)}</td><td>${usd(p.liquidityUsd)}</td><td>${usd(p.vol.h24)}</td><td>${usd(p.fdv || p.mcap)}</td><td><span class="cn-up">${b.toLocaleString()}</span> / <span class="cn-dn">${se.toLocaleString()}</span>${imbBar(b, se)}</td><td>${badge(r, s)}</td><td>${bar(s.momentum.score)}</td><td>${bar(s.hold.score)}</td><td>${bar(s.social.score)}</td><td><span class="cn-lbl">${screenLabel(s, lists)}</span></td></tr>`;
            })
            .join('')}</tbody></table>`
        : `<div class="cn-empty">${loading ? 'Loading…' : cfg.safeOnly && scored.length ? 'No token passed the safety gates yet (scans still running?). Untick “Safe only” to see all.' : 'Press <b>Scan</b> to load tokens.'}</div>`;
      tw.scrollTop = scrollTop;
    }
  } else if (st) st.innerHTML = `${esc(v.checkMsg ?? 'Paste a contract / mint address: every security provider covering its chain runs, plus the source-code scan.')} ${sourceDots()}`;
  paintDrawer(v);
}

const imbBar = (b: number, s: number) => {
  const t = b + s;
  if (!t) return '';
  return `<span class="cn-imb"><i style="width:${((b / t) * 100).toFixed(0)}%"></i></span>`;
};

function listCard(title: string, sub: string, list: Scored[], val: (s: Scored) => number, lbl: string) {
  const items = list.length
    ? list
        .slice(0, 6)
        .map((s, i) => `<button class="cn-li" data-pick="${esc(scanKey(s.pair.chainId, s.pair.address))}"><em>${i + 1}</em>${icon(s.pair, 18)}<b>${esc(s.pair.symbol)}</b><span class="cn-chain">${esc(chainOf(s.pair.chainId).label)}</span><span class="cn-mut">${lbl} ${val(s)} · Safety ${s.safety.score}</span>${pct(s.pair.chg.h24)}</button>`)
        .join('')
    : '<div class="cn-mut cn-pad">None yet: tokens qualify after their deep scan passes every gate.</div>';
  return `<div class="cn-card"><div class="cn-card-h"><b>${title}</b><small>${sub}</small></div>${items}</div>`;
}

const HOSTS: Array<[string, string]> = [
  ['api.dexscreener.com', 'DexScreener'],
  ['api.geckoterminal.com', 'GeckoTerminal'],
  ['api.gopluslabs.io', 'GoPlus'],
  ['api.honeypot.is', 'honeypot.is'],
  ['api.rugcheck.xyz', 'RugCheck'],
  ['sourcify.dev', 'Sourcify'],
  ['public-api.dextools.io', 'DEXTools'],
  ['public-api.birdeye.so', 'Birdeye'],
  ['streaming.bitquery.io', 'Bitquery'],
];
function sourceDots(): string {
  return `<span class="cn-dots">${HOSTS.map(([h, n]) => {
    const s = hostStatus.get(h);
    return s ? `<span class="cn-dot ${s.ok ? 'ok' : 'bad'}" title="${esc(n)}: ${s.ok ? `OK ${s.ms} ms` : esc(s.error ?? 'error')}">${esc(n)}</span>` : '';
  }).join('')}</span>`;
}

// ── Detail drawer ──────────────────────────────────────────────────────────

const DTABS: Array<[string, string]> = [
  ['overview', 'Overview'],
  ['security', 'Security'],
  ['code', 'Contract code'],
  ['holders', 'Holders / LP'],
  ['chart', 'Chart & technicals'],
  ['socials', 'Socials'],
];

function paintDrawer(v: View) {
  const dr = v.body.querySelector<HTMLElement>('.cn-drawer');
  if (!dr) return;
  const r = v.sel ? rows.get(v.sel) : undefined;
  if (!r) {
    dr.hidden = true;
    v.drawnVer = undefined;
    return;
  }
  const sig = `${r.key}|${r.ver}|${v.tab}|${v.tf}|${v.codeFile ?? ''}|${inWatch(r.pair.chainId, r.pair.address)}`;
  if (v.drawnVer === sig && !dr.hidden) return;
  v.drawnVer = sig;
  dr.hidden = false;
  const s = scoredOf(r);
  const p = r.pair;
  const scrollEl = dr.querySelector<HTMLElement>('.cn-dbody');
  const keepScroll = scrollEl && dr.dataset.k === `${r.key}|${v.tab}` ? scrollEl.scrollTop : 0;
  dr.dataset.k = `${r.key}|${v.tab}`;
  const [vt, vc] = VERDICT[s.safety.verdict];
  dr.innerHTML = `<div class="cn-dhead">${icon(p, 34)}<div class="cn-dtitle"><b>${esc(p.name)}</b> <span class="cn-mut">${esc(p.symbol)} / ${esc(p.quoteSymbol)}</span><br><span class="cn-chain">${esc(chainOf(p.chainId).label)}</span> <span class="cn-mut">${esc(p.dexId)} · ${age(p)} old · </span><code class="cn-addr" title="${esc(p.address)}">${esc(short(p.address))}</code> <button class="cn-mini" data-copy="${esc(p.address)}" title="Copy address">⧉ Copy</button></div>
<div class="cn-dprice">${price(p.priceUsd)}<br>${pct(p.chg.h24)} <small class="cn-mut">24h</small></div>
<span class="cn-badge cn-big ${vc}">${r.scanning ? '<i class="cn-spin"></i>' : ''}${vt}${s.safety.verdict !== 'unknown' ? ` ${s.safety.score}` : ''}</span>
<div class="cn-dacts"><button class="cn-mini${inWatch(p.chainId, p.address) ? ' on' : ''}" data-watch="${esc(r.key)}">${inWatch(p.chainId, p.address) ? '★ Watching' : '☆ Watch'}</button><button class="cn-mini" data-act="rescan" title="Run every provider again">↻ Rescan</button>${v.kind === 'scanner' ? '<button class="cn-mini" data-act="close" title="Close">✕</button>' : ''}</div></div>
<div class="cn-links">${link(dextoolsUrl(p.chainId, p.pairAddress), 'DEXTools ↗')}${link(dexscreenerUrl(p.chainId, p.pairAddress), 'DexScreener ↗')}${link(geckoterminalUrl(p.chainId, p.pairAddress), 'GeckoTerminal ↗')}${link(birdeyeUrl(p.chainId, p.address), 'Birdeye ↗')}${link(dexguruUrl(p.chainId, p.address), 'DexGuru ↗')}${link(poocoinUrl(p.chainId, p.address), 'PooCoin ↗')}${link(explorerUrl(p.chainId, p.address), 'Explorer ↗')}${p.chainId === 'solana' ? link(`https://rugcheck.xyz/tokens/${encodeURIComponent(p.address)}`, 'RugCheck ↗') : ''}${chainOf(p.chainId).honeypotIs ? link(`https://honeypot.is/?address=${encodeURIComponent(p.address)}`, 'honeypot.is ↗') : ''}${chainOf(p.chainId).goplus ? link(`https://gopluslabs.io/token-security/${chainOf(p.chainId).goplus}/${encodeURIComponent(p.address)}`, 'GoPlus ↗') : ''}</div>
${sourcesLine(r)}
<div class="cn-dtabs">${DTABS.map(([k, t]) => `<button data-dtab="${k}" class="${v.tab === k ? 'on' : ''}">${t}</button>`).join('')}</div>
<div class="cn-dbody">${tabHtml(v, r, s)}</div>`;
  const nb = dr.querySelector<HTMLElement>('.cn-dbody');
  if (nb) nb.scrollTop = keepScroll;
  if (v.tab === 'chart') {
    if (r.candlesTf !== v.tf) {
      if (r.candlesTf !== `…${v.tf}`) {
        r.candlesTf = `…${v.tf}`;
        void loadTech(r, v.tf);
      }
    } else drawChart(dr.querySelector<HTMLCanvasElement>('.cn-chart'), r.candles ?? []);
  }
}

/** Which providers answered for this token (market data + deep scan), and which failed. */
function sourcesLine(r: Row): string {
  const ok = [r.pair.source === 'geckoterminal' ? 'GeckoTerminal' : 'DexScreener'];
  if (r.candles?.length) ok.push('GeckoTerminal OHLCV');
  const sc = r.scan;
  if (sc) ok.push(...sc.answered);
  const bad = sc ? Object.entries(sc.errors).filter(([k]) => !sc.answered.includes(k)) : [];
  return `<div class="cn-srcline"><small class="cn-mut">Sources:</small> ${[...new Set(ok)].map((n) => `<span class="cn-dot ok">${esc(n)}</span>`).join(' ')}${bad.map(([k, e]) => `<span class="cn-dot bad" title="${esc(e)}">${esc(k)}</span>`).join(' ')}${r.scanning ? ' <i class="cn-spin"></i>' : !sc ? ' <small class="cn-mut">deep scan pending</small>' : ''}</div>`;
}

function partsHtml(parts: Part[]): string {
  return `<table class="cn-parts">${parts.map((x) => `<tr><td>${esc(x.label)}</td><td class="${x.pts > 0 ? 'cn-up' : x.pts < 0 ? 'cn-dn' : 'cn-mut'}">${x.pts > 0 ? '+' : ''}${x.pts}</td><td class="cn-mut">${esc(x.why)}</td></tr>`).join('')}</table>`;
}

function tabHtml(v: View, r: Row, s: Scored): string {
  const p = r.pair;
  const sec = r.scan?.security;
  switch (v.tab) {
    case 'security':
      return securityHtml(r, sec);
    case 'code':
      return codeHtml(v, r);
    case 'holders':
      return holdersHtml(sec);
    case 'chart':
      return chartHtml(v, r);
    case 'socials':
      return socialsHtml(p, s);
    default: {
      const g = s.safety.gates;
      const stat = (k: string, val: string) => `<div class="cn-stat"><small>${k}</small><b>${val}</b></div>`;
      return `${g.length ? `<div class="cn-gates"><b>✖ Failed hard gates (excluded from the safe lists):</b><ul>${g.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : r.scan ? '<div class="cn-pass">✔ No hard gate failed.</div>' : r.scanning ? '<div class="cn-mut cn-pad"><i class="cn-spin"></i> Deep scan running…</div>' : ''}
<div class="cn-stats">${stat('Liquidity', usd(p.liquidityUsd))}${stat('FDV', usd(p.fdv))}${stat('Market cap', usd(p.mcap))}${stat('FDV / liq', p.liquidityUsd > 0 ? `${((p.fdv || p.mcap) / p.liquidityUsd).toFixed(1)}×` : '—')}${stat('Holders', sec?.holderCount ? sec.holderCount.toLocaleString() : '—')}${stat('Pair age', age(p))}${r.scan?.traders ? stat(`24h traders (${esc(r.scan.traders.source)})`, [r.scan.traders.buyers !== undefined ? `${r.scan.traders.buyers.toLocaleString()} buyers` : '', r.scan.traders.sellers !== undefined ? `${r.scan.traders.sellers.toLocaleString()} sellers` : '', r.scan.traders.wallets24h !== undefined ? `${r.scan.traders.wallets24h.toLocaleString()} wallets` : ''].filter(Boolean).join(' · ') || '—') : ''}</div>
<table class="cn-win"><tr><th></th>${WINS.map((w) => `<th>${w}</th>`).join('')}</tr><tr><td>Change</td>${WINS.map((w) => `<td>${pct(p.chg[w])}</td>`).join('')}</tr><tr><td>Volume</td>${WINS.map((w) => `<td>${usd(p.vol[w])}</td>`).join('')}</tr><tr><td>Buys</td>${WINS.map((w) => `<td class="cn-up">${p.buys[w].toLocaleString()}</td>`).join('')}</tr><tr><td>Sells</td>${WINS.map((w) => `<td class="cn-dn">${p.sells[w].toLocaleString()}</td>`).join('')}</tr><tr><td>Buy share</td>${WINS.map((w) => `<td>${p.buys[w] + p.sells[w] ? `${((p.buys[w] / (p.buys[w] + p.sells[w])) * 100).toFixed(0)}%` : '—'}</td>`).join('')}</tr></table>
<div class="cn-scores">
<details open><summary>🛡 Safety <b>${s.safety.score}</b> <span class="cn-badge ${VERDICT[s.safety.verdict][1]}">${VERDICT[s.safety.verdict][0]}</span></summary>${partsHtml(s.safety.parts)}</details>
<details><summary>⚡ Momentum <b>${s.momentum.score}</b>${r.tech ? '' : ' <small class="cn-mut">(open Chart for the EMA / RSI part)</small>'}</summary>${partsHtml(s.momentum.parts)}</details>
<details><summary>🏦 Hold <b>${s.hold.score}</b></summary>${partsHtml(s.hold.parts)}</details>
<details><summary>💬 Social <b>${s.social.score}</b></summary>${partsHtml(s.social.parts)}</details>
</div>${NOTE}`;
    }
  }
}

const yesNo = (v: boolean | undefined, bad: boolean, txt?: [string, string]) => {
  if (v === undefined) return '<span class="cn-mut">—</span>';
  const isBad = v === bad;
  return `<span class="${isBad ? 'cn-dn' : 'cn-up'}">${isBad ? '✖' : '✔'} ${txt ? (v ? txt[0] : txt[1]) : v ? 'Yes' : 'No'}</span>`;
};
const taxCell = (t: number | undefined) => (t === undefined ? '<span class="cn-mut">—</span>' : `<span class="${t > 20 ? 'cn-dn' : t > 5 ? 'cn-warn' : 'cn-up'}">${t.toFixed(t < 10 ? 2 : 1)}%</span>`);

function securityHtml(r: Row, sec: Security | undefined): string {
  if (!r.scan) return r.scanning ? '<div class="cn-pad"><i class="cn-spin"></i> Running GoPlus, honeypot.is / RugCheck, Sourcify…</div>' : '<div class="cn-pad">Not scanned yet. <button class="cn-mini" data-act="rescan">Run deep scan</button></div>';
  const s = sec ?? emptySecurity();
  const sc = r.scan;
  const rowsH: Array<[string, string, string]> = [
    ['Honeypot', yesNo(s.isHoneypot, true), 'GoPlus / honeypot.is / DEXTools'],
    ['Buy + sell simulation', s.simulationOk === undefined ? '<span class="cn-mut">—</span>' : yesNo(s.simulationOk, false, ['Passed', 'FAILED']), 'honeypot.is runs a real buy and sell on a fork'],
    ['Buy tax', taxCell(s.buyTax), ''],
    ['Sell tax', taxCell(s.sellTax), '> 20% is a hard fail'],
    ['Transfer tax', taxCell(s.transferTax), ''],
    ['Can sell all', s.cannotSell === undefined ? '<span class="cn-mut">—</span>' : yesNo(!s.cannotSell, false), ''],
    ['Source verified', yesNo(s.openSource, false), ''],
    ['Owner renounced', yesNo(s.ownerRenounced, false), s.ownerAddress && !s.ownerRenounced ? `Owner ${esc(short(s.ownerAddress))}` : ''],
    ['Mintable', yesNo(s.mintable, true), 'Unrenounced → hard fail'],
    ['Owner can change balances', yesNo(s.ownerChangeBalance, true), 'Hard fail'],
    ['Hidden owner', yesNo(s.hiddenOwner, true), ''],
    ['Can take back ownership', yesNo(s.canTakeBackOwnership, true), ''],
    ['Blacklist', yesNo(s.blacklist, true), 'Unrenounced → hard fail'],
    ['Whitelist', yesNo(s.whitelist, true), ''],
    ['Transfers pausable', yesNo(s.transferPausable, true), ''],
    ['Tax modifiable', yesNo(s.taxModifiable, true), ''],
    ['Trading cooldown', yesNo(s.tradingCooldown, true), ''],
    ['Anti-whale modifiable', yesNo(s.antiWhaleModifiable, true), ''],
    ['Upgradeable proxy', yesNo(s.proxy, true), ''],
    ['selfdestruct', yesNo(s.selfdestruct, true), ''],
    ['External call', yesNo(s.externalCall, true), ''],
    ['Freeze authority (Solana)', yesNo(s.freezeAuthority, true), 'Hard fail'],
    ['Mutable metadata (Solana)', yesNo(s.metadataMutable, true), ''],
    ['Transfer hook (Token-2022)', yesNo(s.transferHook, true), ''],
    ['Creator made honeypots', yesNo(s.honeypotSameCreator, true), ''],
    ['LP locked / burned', s.lpLockedPct === undefined ? '<span class="cn-mut">—</span>' : `<span class="${s.lpLockedPct >= 90 ? 'cn-up' : s.lpLockedPct >= 50 ? 'cn-warn' : 'cn-dn'}">${s.lpLockedPct.toFixed(1)}%</span>`, ''],
    ['CEX listings', s.inCex.length ? esc(s.inCex.join(', ')) : '<span class="cn-mut">—</span>', ''],
  ];
  const shown = rowsH.filter(([, v]) => !v.includes('cn-mut">—'));
  const hidden = rowsH.length - shown.length;
  const prov = sc.covered.map((c) => `<span class="cn-dot ${sc.errors[c] ? 'bad' : 'ok'}" title="${esc(sc.errors[c] ?? 'answered')}">${esc(c)}${sc.errors[c] ? ` · ${esc(sc.errors[c])}` : ''}</span>`).join(' ');
  return `<div class="cn-pad"><small class="cn-mut">Providers:</small> ${prov || '<span class="cn-mut">none cover this chain</span>'}${dextoolsKey() || coinKey('birdeyeKey') ? '' : ' <small class="cn-mut">· DEXTools / Birdeye / Bitquery: add keys in Coin → Settings</small>'}</div>
<table class="cn-sec">${shown.map(([k, val, n]) => `<tr><td>${k}</td><td>${val}</td><td class="cn-mut">${n}</td></tr>`).join('')}</table>${hidden ? `<div class="cn-mut cn-pad">${hidden} checks not reported by the providers for this chain.</div>` : ''}
${s.risks.length ? `<h4>Provider flags</h4><ul class="cn-risks">${s.risks.map((x) => `<li class="${x.level === 'danger' ? 'cn-dn' : x.level === 'warn' ? 'cn-warn' : 'cn-mut'}"><b>${esc(x.name)}</b>${x.description ? ` — ${esc(x.description)}` : ''}</li>`).join('')}</ul>` : ''}
${s.notes.length ? `<ul class="cn-risks">${s.notes.map((n) => `<li class="cn-mut">${esc(n)}</li>`).join('')}</ul>` : ''}`;
}

const SEVC: Record<string, string> = { high: 'cn-dn', medium: 'cn-warn', low: 'cn-mut', info: 'cn-mut' };

function codeHtml(v: View, r: Row): string {
  const c = chainOf(r.pair.chainId);
  if (!c.evm) return `<div class="cn-pad">${c.id === 'solana' ? 'Solana SPL tokens run the shared, audited token program — there is no per-token contract code. The risks live in the mint / freeze / metadata authorities (Security tab) and in the LP (Holders / LP).' : `Source-code scanning covers EVM chains. ${esc(c.label)} is not EVM.`}</div>`;
  const sc = r.scan;
  if (!sc) return r.scanning ? '<div class="cn-pad"><i class="cn-spin"></i> Fetching verified source from Sourcify…</div>' : '<div class="cn-pad"><button class="cn-mini" data-act="rescan">Run deep scan</button></div>';
  if (!sc.sources?.length) {
    const os = sc.security.openSource;
    return `<div class="cn-pad">${sc.errors.Sourcify ? `Sourcify error: ${esc(sc.errors.Sourcify)}. ` : ''}No verified source on Sourcify for this address. ${os === true ? 'GoPlus / honeypot.is report it as verified on the explorer: read it there.' : os === false ? '<b class="cn-dn">The providers report the source as NOT verified — nobody can check what it does.</b>' : ''} ${link(explorerUrl(r.pair.chainId, r.pair.address) ? `${explorerUrl(r.pair.chainId, r.pair.address)}#code` : undefined, 'Open the explorer’s code tab ↗')}</div>`;
  }
  const rep = sc.code;
  const files = sc.sources;
  const cur = files.find((f) => f.path === v.codeFile) ?? files.find((f) => rep?.findings[0]?.file === f.path) ?? files[0];
  const flines = new Map<number, Finding[]>();
  for (const f of rep?.findings ?? []) if (f.file === cur.path) flines.set(f.line, [...(flines.get(f.line) ?? []), f]);
  const src = cur.content.split('\n');
  const MAXL = 4000;
  const view = src
    .slice(0, MAXL)
    .map((l, i) => {
      const f = flines.get(i + 1);
      return `<div class="cn-ln${f ? ` hl ${SEVC[f[0].severity]}` : ''}" id="cnl-${i + 1}"${f ? ` title="${esc(f.map((x) => x.title).join(' · '))}"` : ''}><i>${i + 1}</i>${esc(l.replace(/\r$/, ''))}</div>`;
    })
    .join('');
  return `<div class="cn-pad"><b class="cn-up">✔ Verified source</b> <span class="cn-mut">(Sourcify) · ${files.length} files · ${rep?.scannedFiles ?? 0} scanned (library files and flattened OpenZeppelin / Uniswap sections skipped) · ${rep?.lines.toLocaleString() ?? 0} lines</span><br>
<span class="cn-dn">${rep?.counts.high ?? 0} high</span> · <span class="cn-warn">${rep?.counts.medium ?? 0} medium</span> · <span class="cn-mut">${rep?.counts.low ?? 0} low · ${rep?.counts.info ?? 0} info</span></div>
${rep?.findings.length ? `<table class="cn-find">${rep.findings
    .map((f) => `<tr data-goto="${esc(f.file)}|${f.line}"><td><span class="cn-sev ${SEVC[f.severity]}">${f.severity}</span></td><td><b>${esc(f.title)}</b><br><small class="cn-mut">${esc(f.why)}</small><br><code>${esc(f.file.split('/').pop())}:${f.line}</code> <code class="cn-ex">${esc(f.excerpt)}</code></td></tr>`)
    .join('')}</table>` : '<div class="cn-pass">✔ No risky pattern found in the token’s own code.</div>'}
<div class="cn-pad cn-mut"><small>Pattern scan: blacklist / bot lists, fee setters without a cap, owner mint, balance edits, pause / trading switches, max-tx setters, external calls in transfer, tx.origin, selfdestruct, delegatecall / upgradeable proxies, fake renounce. A finding is a reason to read that code, not proof.</small></div>
<div class="cn-codebar"><select data-k="codeFile">${files.map((f) => `<option value="${esc(f.path)}"${f === cur ? ' selected' : ''}>${esc(f.path)}${(rep?.findings ?? []).some((x) => x.file === f.path) ? ' ⚑' : ''}</option>`).join('')}</select>${src.length > MAXL ? `<small class="cn-mut">first ${MAXL} of ${src.length} lines</small>` : ''}</div>
<div class="cn-code">${view}</div>`;
}

function holderTable(list: Holder[], title: string): string {
  if (!list.length) return '';
  return `<h4>${title}</h4><table class="cn-hold"><tr><th>#</th><th>Address</th><th>Share</th><th></th></tr>${list
    .slice(0, 15)
    .map((h, i) => `<tr><td>${i + 1}</td><td><code title="${esc(h.address)}">${esc(short(h.address))}</code> ${h.tag ? `<small class="cn-mut">${esc(h.tag)}</small>` : ''}</td><td><span class="cn-meter"><i style="width:${Math.min(100, h.pct).toFixed(1)}%;background:${h.pct > 10 ? '#ef5350' : '#26a69a'}"></i><b>${h.pct.toFixed(2)}%</b></span></td><td>${h.locked ? '🔒 locked' : ''}${h.isContract ? ' 📄 contract' : ''}</td></tr>`)
    .join('')}</table>`;
}

function holdersHtml(sec: Security | undefined): string {
  if (!sec || !sec.sources.length) return '<div class="cn-pad cn-mut">No holder data (the deep scan has not run, or no provider covers this chain).</div>';
  const st = (k: string, v: string) => `<div class="cn-stat"><small>${k}</small><b>${v}</b></div>`;
  const f = (n: number | undefined) => (n === undefined ? '—' : `${n.toFixed(1)}%`);
  return `<div class="cn-stats">${st('Holders', sec.holderCount?.toLocaleString() ?? '—')}${st('Top 10 share', f(sec.top10Pct))}${st('Creator', f(sec.creatorPct))}${st('Owner', f(sec.ownerPct))}${st('LP locked / burned', f(sec.lpLockedPct))}</div>
<div class="cn-mut cn-pad"><small>Top-10 share excludes burn addresses, locked wallets and the token's own DEX pairs.</small></div>${holderTable(sec.topHolders, 'Top holders')}${holderTable(sec.lpHolders, 'LP token holders')}`;
}

function chartHtml(v: View, r: Row): string {
  const t = r.tech;
  const tfb = Object.keys(TF)
    .map((k) => `<button data-tf="${k}" class="${v.tf === k ? 'on' : ''}">${k}</button>`)
    .join('');
  const loadingC = r.candlesTf !== v.tf;
  const nC = r.candles?.length ?? 0;
  const tv = r.candlesTf === v.tf && nC ? technicals(r.candles ?? []) : undefined;
  const show = tv ?? t;
  const st = (k: string, val: string) => `<div class="cn-stat"><small>${k}</small><b>${val}</b></div>`;
  return `<div class="cn-seg cn-tfs">${tfb}</div><span class="cn-mut"> GeckoTerminal OHLCV · EMA20 <i style="color:#ffca28">━</i> EMA50 <i style="color:#42a5f5">━</i></span>
${loadingC ? '<div class="cn-pad"><i class="cn-spin"></i> Loading candles…</div>' : nC ? '<canvas class="cn-chart"></canvas>' : `<div class="cn-pad cn-mut">No candles (${esc(chainOf(r.pair.chainId).gt ? 'GeckoTerminal has no history for this pool yet, or rate-limited' : 'GeckoTerminal does not cover this chain')}).</div>`}
${show ? `<div class="cn-stats">${st('Trend', `<span class="${show.trend === 'up' ? 'cn-up' : show.trend === 'down' ? 'cn-dn' : ''}">${show.trend}</span>`)}${st('RSI(14)', show.rsi.toFixed(1))}${st('Off high', `${show.ddPct.toFixed(1)}%`)}${st('Window return', `${show.retPct.toFixed(1)}%`)}${st('Bar volatility', `${show.volPct.toFixed(2)}%`)}${st('Bars', String(show.bars))}</div>
<div class="cn-mut cn-pad"><small>Trend = close vs EMA20 vs EMA50 with EMA20 slope. Momentum and Hold scores use the 1h series.</small></div>` : ''}`;
}

function socialsHtml(p: TokenPair, s: Scored): string {
  const so = socialsOf(p);
  const item = (ic: string, name: string, u?: string) => (u ? `<div class="cn-soc">${ic} <b>${name}</b> ${link(u, esc(u.replace(/^https?:\/\//, '').slice(0, 60)))}</div>` : `<div class="cn-soc cn-mut">${ic} ${name}: not listed</div>`);
  return `${item('🌐', 'Website', so.website)}${p.websites.slice(1).map((w) => item('🌐', 'Website', w)).join('')}${item('𝕏', 'X / Twitter', so.x)}${item('✈', 'Telegram', so.telegram)}${so.discord ? item('🎮', 'Discord', so.discord) : ''}${so.other.map((o) => item('🔗', esc(o.type || 'Link'), o.url)).join('')}
<h4>Social presence ${s.social.score}/100</h4>${partsHtml(s.social.parts)}
<div class="cn-mut cn-pad"><small>Links come from the token's DexScreener profile. X is not scraped: follower counts and engagement are not measured. Paid DexScreener boosts are promotion, not organic interest.</small></div>`;
}

function drawChart(cv: HTMLCanvasElement | null, c: Candle[]) {
  if (!cv || c.length < 2) return;
  const W = Math.max(300, cv.parentElement?.clientWidth ?? 600) - 4;
  const H = 300;
  const dpr = window.devicePixelRatio || 1;
  cv.width = W * dpr;
  cv.height = H * dpr;
  cv.style.width = `${W}px`;
  cv.style.height = `${H}px`;
  const g = cv.getContext('2d');
  if (!g) return;
  g.scale(dpr, dpr);
  const mainH = H - 70;
  const lo = Math.min(...c.map((x) => x.l));
  const hi = Math.max(...c.map((x) => x.h));
  const padR = 64;
  const n = c.length;
  const bw = (W - padR) / n;
  const y = (v: number) => 6 + (1 - (v - lo) / (hi - lo || 1)) * (mainH - 12);
  g.fillStyle = 'rgba(255,255,255,.03)';
  g.fillRect(0, 0, W, H);
  g.strokeStyle = 'rgba(255,255,255,.06)';
  g.fillStyle = 'rgba(255,255,255,.55)';
  g.font = '10px system-ui, sans-serif';
  for (let i = 0; i <= 4; i++) {
    const v = lo + ((hi - lo) * i) / 4;
    const yy = y(v);
    g.beginPath();
    g.moveTo(0, yy);
    g.lineTo(W - padR, yy);
    g.stroke();
    g.fillText(v >= 1 ? v.toFixed(3) : v.toPrecision(3), W - padR + 4, yy + 3);
  }
  const vmax = Math.max(...c.map((x) => x.v)) || 1;
  c.forEach((k, i) => {
    const x = i * bw + bw / 2;
    const up = k.c >= k.o;
    g.strokeStyle = g.fillStyle = up ? '#26a69a' : '#ef5350';
    g.beginPath();
    g.moveTo(x, y(k.h));
    g.lineTo(x, y(k.l));
    g.stroke();
    const top = y(Math.max(k.o, k.c));
    g.fillRect(x - Math.max(1, bw * 0.35), top, Math.max(2, bw * 0.7), Math.max(1, y(Math.min(k.o, k.c)) - top));
    g.globalAlpha = 0.25;
    const vh = (k.v / vmax) * 40;
    g.fillRect(x - Math.max(1, bw * 0.35), mainH - vh, Math.max(2, bw * 0.7), vh);
    g.globalAlpha = 1;
  });
  const line = (vals: number[], col: string) => {
    g.strokeStyle = col;
    g.lineWidth = 1.3;
    g.beginPath();
    vals.forEach((v, i) => (i ? g.lineTo(i * bw + bw / 2, y(v)) : g.moveTo(bw / 2, y(v))));
    g.stroke();
    g.lineWidth = 1;
  };
  const closes = c.map((x) => x.c);
  line(ema(closes, 20), '#ffca28');
  if (n > 50) line(ema(closes, 50), '#42a5f5');
  // RSI pane
  const top = mainH + 8;
  const rh = H - top - 4;
  g.strokeStyle = 'rgba(255,255,255,.1)';
  g.strokeRect(0, top, W - padR, rh);
  const ry = (v: number) => top + (1 - v / 100) * rh;
  g.setLineDash([3, 3]);
  for (const lv of [30, 70]) {
    g.beginPath();
    g.moveTo(0, ry(lv));
    g.lineTo(W - padR, ry(lv));
    g.stroke();
  }
  g.setLineDash([]);
  const rs: number[] = [];
  for (let i = 0; i < n; i++) rs.push(i >= 15 ? rsiAt(closes, i) : NaN);
  g.strokeStyle = '#ab47bc';
  g.beginPath();
  let started = false;
  rs.forEach((v, i) => {
    if (Number.isNaN(v)) return;
    const xx = i * bw + bw / 2;
    if (!started) {
      g.moveTo(xx, ry(v));
      started = true;
    } else g.lineTo(xx, ry(v));
  });
  g.stroke();
  g.fillStyle = 'rgba(255,255,255,.55)';
  g.fillText('RSI 14', W - padR + 4, top + 10);
}
let rsiCache: { ref: number[]; out: number[] } | undefined;
function rsiAt(closes: number[], i: number): number {
  if (rsiCache?.ref !== closes) {
    const out: number[] = [];
    let g = 0;
    let l = 0;
    for (let k = 1; k < closes.length; k++) {
      const d = closes[k] - closes[k - 1];
      if (k <= 14) {
        g += Math.max(0, d) / 14;
        l += Math.max(0, -d) / 14;
      } else {
        g = (g * 13 + Math.max(0, d)) / 14;
        l = (l * 13 + Math.max(0, -d)) / 14;
      }
      out[k] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    }
    rsiCache = { ref: closes, out };
  }
  return rsiCache.out[i] ?? NaN;
}

// ── Events ─────────────────────────────────────────────────────────────────

function select(v: View, key: string) {
  v.sel = key;
  v.codeFile = undefined;
  v.drawnVer = undefined;
  const r = rows.get(key);
  if (r) {
    enqueue(key, true);
    if (!r.tech && !r.candlesTf) {
      r.candlesTf = '…1h';
      void loadTech(r, '1h');
    }
  }
  schedule();
}

async function runCheck(v: View, q: string, chain: string) {
  q = q.trim();
  if (!q) return;
  v.checkMsg = 'Looking up…';
  schedule();
  try {
    let pairs = bestPairs(await dexSearch(q)).filter((p) => !chain || p.chainId === chain);
    const exact = pairs.filter((p) => p.address.toLowerCase() === q.toLowerCase());
    if (exact.length) pairs = exact;
    pairs.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
    let p = pairs[0];
    if (!p && (isEvmAddress(q) || isSolanaAddress(q))) {
      const c = chain || (isSolanaAddress(q) ? 'solana' : '');
      if (!c) {
        v.checkMsg = 'DexScreener does not list this address yet: pick its chain to run the security scan anyway.';
        schedule();
        return;
      }
      p = { chainId: c, dexId: '', pairAddress: q, address: q, name: short(q), symbol: '?', quoteSymbol: '', priceUsd: 0, liquidityUsd: 0, fdv: 0, mcap: 0, vol: { m5: 0, h1: 0, h6: 0, h24: 0 }, chg: { m5: 0, h1: 0, h6: 0, h24: 0 }, buys: { m5: 0, h1: 0, h6: 0, h24: 0 }, sells: { m5: 0, h1: 0, h6: 0, h24: 0 }, createdAt: 0, websites: [], socials: [], boosts: 0, source: 'dexscreener' };
    }
    if (!p) {
      v.checkMsg = 'Nothing found on DexScreener for that.';
      schedule();
      return;
    }
    const r = upsert(p);
    v.checkMsg = pairs.length > 1 ? `Best of ${pairs.length} matches (deepest liquidity). Use the address for an exact token.` : 'Deep check running on every provider for this chain…';
    select(v, r.key);
  } catch (e) {
    v.checkMsg = `Lookup failed: ${e instanceof Error ? e.message : String(e)}`;
    schedule();
  }
}

function wire(v: View): () => void {
  const body = v.body;
  const onClick = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const btn = t.closest<HTMLElement>('[data-mode],[data-act],[data-sort],[data-watch],[data-copy],[data-dtab],[data-tf],[data-pick],[data-goto],tr[data-key]');
    if (!btn || !body.contains(btn)) return;
    if (btn.tagName === 'A') return;
    const d = btn.dataset;
    if (d.mode) {
      cfg.mode = d.mode as Mode;
      saveCfg();
      body.querySelectorAll<HTMLElement>('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === cfg.mode));
      if (cfg.mode === 'search') body.querySelector<HTMLInputElement>('[data-k=q]')?.focus();
      void runScan();
    } else if (d.act === 'scan') void runScan();
    else if (d.act === 'check') {
      const q = body.querySelector<HTMLInputElement>('[data-k=checkQ]')?.value ?? '';
      const c = body.querySelector<HTMLSelectElement>('[data-k=checkChain]')?.value ?? '';
      void runCheck(v, q, c);
    } else if (d.act === 'close') {
      v.sel = undefined;
      schedule();
    } else if (d.act === 'rescan') {
      const r = v.sel ? rows.get(v.sel) : undefined;
      if (r) {
        r.scan = undefined;
        r.ver++;
        forgetScan(r.pair.chainId, r.pair.address);
        enqueue(r.key, true);
      }
    } else if (d.sort) {
      if (cfg.sortK === d.sort) cfg.sortDir = cfg.sortDir > 0 ? -1 : 1;
      else {
        cfg.sortK = d.sort;
        cfg.sortDir = d.sort === 'sym' ? 1 : -1;
      }
      saveCfg();
      schedule();
    } else if (d.watch) {
      e.stopPropagation();
      const r = rows.get(d.watch);
      if (r) toggleWatch(r.pair);
      for (const x of views) x.drawnVer = undefined;
      schedule();
    } else if (d.copy) {
      void navigator.clipboard?.writeText(d.copy).then(
        () => {
          btn.textContent = '✔ Copied';
          setTimeout(() => (btn.textContent = '⧉ Copy'), 1200);
        },
        () => undefined,
      );
    } else if (d.dtab) {
      v.tab = d.dtab;
      schedule();
    } else if (d.tf) {
      v.tf = d.tf;
      schedule();
    } else if (d.pick) select(v, d.pick);
    else if (d.goto) {
      const [file, line] = d.goto.split('|');
      v.codeFile = file;
      paintDrawer(v);
      body.querySelector(`#cnl-${Number(line)}`)?.scrollIntoView({ block: 'center' });
    } else if (d.key) select(v, d.key);
  };
  const onChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset.k;
    if (!k) return;
    if (k === 'chain') cfg.chain = t.value;
    else if (k === 'minLiq') cfg.minLiq = Number(t.value) || 0;
    else if (k === 'safeOnly') cfg.safeOnly = t.checked;
    else if (k === 'auto') cfg.auto = t.checked;
    else if (k === 'codeFile') {
      v.codeFile = t.value;
      return schedule();
    } else return;
    saveCfg();
    if (k === 'chain' || k === 'minLiq') void runScan();
    else schedule();
    syncTimer();
  };
  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLInputElement;
    if (e.key !== 'Enter') return;
    if (t.dataset.k === 'q') {
      cfg.q = t.value;
      if (cfg.q.trim()) cfg.mode = 'search';
      saveCfg();
      body.querySelectorAll<HTMLElement>('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === cfg.mode));
      void runScan();
    } else if (t.dataset.k === 'checkQ') {
      const c = body.querySelector<HTMLSelectElement>('[data-k=checkChain]')?.value ?? '';
      void runCheck(v, t.value, c);
    }
  };
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);
  body.addEventListener('keydown', onKey);
  return () => {
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
    body.removeEventListener('keydown', onKey);
  };
}

let timer = 0;
function syncTimer() {
  const want = cfg.auto && [...views].some((v) => v.kind === 'scanner' && v.body.isConnected);
  if (want && !timer) timer = window.setInterval(() => void runScan(), Math.max(30, cfg.autoSec) * 1000);
  else if (!want && timer) {
    clearInterval(timer);
    timer = 0;
  }
}

function enlarge(body: HTMLElement, w: number, h: number) {
  const win = body.closest<HTMLElement>('.mini-win');
  if (!win || parseInt(win.style.width, 10) > 460) return;
  const W = Math.min(w, window.innerWidth - 40);
  const H = Math.min(h, window.innerHeight - 120);
  Object.assign(win.style, { width: `${W}px`, height: `${H}px`, left: `${Math.max(20, (window.innerWidth - W) / 2)}px`, top: `${Math.max(70, (window.innerHeight - H) / 2)}px` });
}

function buildScanner(body: HTMLElement): () => void {
  const v: View = { body, kind: 'scanner', tab: 'overview', tf: '1h' };
  views.add(v);
  scannerShell(v);
  enlarge(body, 1320, 820);
  const off = wire(v);
  void loadDextoolsKey();
  if (!order.length && !loading) void runScan();
  else schedule();
  syncTimer();
  return () => {
    off();
    views.delete(v);
    syncTimer();
  };
}

function buildCheck(body: HTMLElement): () => void {
  const v: View = { body, kind: 'check', tab: 'overview', tf: '1h' };
  views.add(v);
  checkShell(v);
  enlarge(body, 980, 800);
  const off = wire(v);
  void loadDextoolsKey();
  schedule();
  setTimeout(() => body.querySelector<HTMLInputElement>('[data-k=checkQ]')?.focus(), 50);
  return () => {
    off();
    views.delete(v);
  };
}

const KEYROWS: Array<[CoinKeyName, string, string]> = [
  ['dextoolsKey', 'DEXTools', 'X-API-KEY (developer.dextools.io, paid): token audit'],
  ['birdeyeKey', 'Birdeye', 'X-API-KEY (bds.birdeye.so): token security + overview, 24h wallets'],
  ['bitqueryKey', 'Bitquery', 'OAuth access token (account.bitquery.io): 24h unique buyers / sellers'],
];

function buildSettings(body: HTMLElement): () => void {
  const member = document.documentElement.dataset.tmRole === 'member';
  const render = () => {
    body.innerHTML = `<div class="cn-root cn-set">
<h4>Optional API keys</h4>
${member ? '<p class="cn-mut">Set up by the admin.</p>' : `<p class="cn-mut">Each provider joins the deep scan only when its key is set. Desktop app: stored encrypted by the OS keychain vault; browser build: in this browser only. All pair / token links work without keys.</p>${KEYROWS.map(([n, label, help]) => `<div class="cn-row"><b style="min-width:80px">${label}</b><input type="password" data-key="${n}" placeholder="${coinKey(n) ? '•••••••• saved — type to replace' : esc(help)}" autocomplete="off" spellcheck="false">${n === 'dextoolsKey' ? `<select data-k="dtPlan">${['trial', 'standard', 'advanced', 'pro', 'partner'].map((p) => `<option${p === cfg.dextoolsPlan ? ' selected' : ''}>${p}</option>`).join('')}</select>` : ''}<button class="cn-go" data-s="save" data-n="${n}">Save</button>${coinKey(n) ? `<button class="cn-mini" data-s="forget" data-n="${n}">Forget</button>` : ''}</div>`).join('')}`}
<h4>Scanning</h4>
<div class="cn-row"><label>Deep-scan the top <input type="number" data-k="deepN" min="0" max="100" value="${cfg.deepN}" style="width:60px"> tokens of each scan automatically</label></div>
<div class="cn-row"><label>Auto-refresh every <input type="number" data-k="autoSec" min="30" max="3600" value="${cfg.autoSec}" style="width:70px"> s</label></div>
<p class="cn-mut">Security results are cached 5 min per token; requests are queued per provider under the free rate limits (DexScreener ~300/min, GeckoTerminal ~30/min, GoPlus free tier).</p>
<h4>Sources (live status)</h4>
<table class="cn-sec">${HOSTS.map(([h, n]) => {
      const s = hostStatus.get(h);
      return `<tr><td>${esc(n)}</td><td>${s ? (s.ok ? `<span class="cn-up">✔ OK</span> ${s.ms} ms` : `<span class="cn-dn">✖ ${esc(s.error ?? 'error')}</span>`) : '<span class="cn-mut">not called yet</span>'}</td><td class="cn-mut">${esc(h)}</td></tr>`;
    }).join('')}</table>
<p class="cn-mut">With a key: DEXTools (audit), Birdeye (security / overview), Bitquery (GraphQL trader counts). Keyless: DexScreener (pairs, profiles, boosts), GeckoTerminal (trending / new pools, OHLCV), GoPlus Security (EVM, Solana, Tron), honeypot.is (buy / sell simulation on Ethereum, BSC, Base), RugCheck (Solana), Sourcify (verified source). All are called directly from the app.</p>
${NOTE}</div>`;
  };
  render();
  const onClick = async (e: MouseEvent) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-s]');
    if (!t) return;
    const n = t.dataset.n as CoinKeyName;
    if (t.dataset.s === 'save') {
      const inp = body.querySelector<HTMLInputElement>(`[data-key=${n}]`);
      const plan = body.querySelector<HTMLSelectElement>('[data-k=dtPlan]');
      if (plan) cfg.dextoolsPlan = plan.value;
      saveCfg();
      if (inp?.value.trim()) await setCoinKey(n, inp.value);
      render();
    } else if (t.dataset.s === 'forget') {
      await setCoinKey(n, '');
      render();
    }
  };
  const onChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.k === 'deepN') cfg.deepN = Math.max(0, Math.min(100, Number(t.value) || 0));
    else if (t.dataset.k === 'autoSec') cfg.autoSec = Math.max(30, Math.min(3600, Number(t.value) || 90));
    else return;
    saveCfg();
    if (timer) {
      clearInterval(timer);
      timer = 0;
      syncTimer();
    }
  };
  void loadCoinKeys().then(render);
  const iv = window.setInterval(() => {
    if (!body.contains(document.activeElement)) render();
  }, 5000);
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);
  return () => {
    clearInterval(iv);
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
  };
}

// ── Mount ──────────────────────────────────────────────────────────────────

const CSS = `
.cn-root{display:flex;flex-direction:column;gap:6px;height:100%;min-height:0;font:12px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:6px;box-sizing:border-box}
.cn-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(10px)}
.cn-bar input[type=search],.cn-bar select,.cn-set input,.cn-set select,.cn-codebar select{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:4px 7px;font:inherit}
.cn-bar input[type=search]{min-width:200px;flex:1}
.cn-seg{display:inline-flex;border:1px solid rgba(255,255,255,.12);border-radius:8px;overflow:hidden}
.cn-seg button{background:transparent;border:0;color:inherit;padding:4px 9px;cursor:pointer;font:inherit;opacity:.75}
.cn-seg button.on{background:rgba(38,166,154,.28);opacity:1;font-weight:600}
.cn-chk{display:inline-flex;gap:4px;align-items:center;opacity:.85}
.cn-go{background:linear-gradient(135deg,#26a69a,#00897b);border:0;color:#fff;border-radius:8px;padding:5px 14px;font-weight:600;cursor:pointer}
.cn-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);color:inherit;border-radius:6px;padding:2px 8px;cursor:pointer;font:inherit}
.cn-mini.on{color:#ffca28;border-color:rgba(255,202,40,.4)}
.cn-note{font-size:11px;color:#ffb74d;background:rgba(255,183,77,.08);border:1px solid rgba(255,183,77,.2);border-radius:7px;padding:3px 8px}
.cn-status{font-size:11px;opacity:.85;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.cn-dots{display:inline-flex;gap:4px;flex-wrap:wrap}
.cn-dot{font-size:10px;padding:1px 6px;border-radius:9px;background:rgba(255,255,255,.06)}
.cn-dot::before{content:'●';margin-right:3px}
.cn-dot.ok::before{color:#26a69a}.cn-dot.bad::before{color:#ef5350}
.cn-lists{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.cn-card{border-radius:10px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.08);padding:6px;display:flex;flex-direction:column;gap:2px;min-width:0}
.cn-card-h{display:flex;flex-direction:column;margin-bottom:3px}.cn-card-h small{opacity:.6;font-size:10.5px}
.cn-li{display:flex;gap:6px;align-items:center;background:transparent;border:0;color:inherit;text-align:left;padding:3px 4px;border-radius:6px;cursor:pointer;font:inherit}
.cn-li:hover{background:rgba(255,255,255,.06)}.cn-li em{opacity:.5;font-style:normal;width:12px}.cn-li .cn-mut{flex:1}
.cn-main{display:flex;gap:6px;flex:1;min-height:0}
.cn-tablewrap{flex:1;min-width:0;overflow:auto;border-radius:10px;border:1px solid rgba(255,255,255,.07);background:rgba(0,0,0,.12)}
.cn-t{width:100%;border-collapse:collapse;white-space:nowrap}
.cn-t th{position:sticky;top:0;background:rgba(22,26,32,.96);backdrop-filter:blur(6px);text-align:right;padding:5px 6px;font-weight:600;font-size:11px;cursor:pointer;user-select:none;z-index:1;border-bottom:1px solid rgba(255,255,255,.1)}
.cn-t th.asc::after{content:' ▲';font-size:8px}.cn-t th.desc::after{content:' ▼';font-size:8px}
.cn-t td{padding:4px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.045)}
.cn-t td:nth-child(2),.cn-t th:nth-child(2){text-align:left}
.cn-t tbody tr{cursor:pointer}.cn-t tbody tr:hover{background:rgba(255,255,255,.04)}.cn-t tr.sel{background:rgba(38,166,154,.12)}
.cn-tok{display:flex;gap:6px;align-items:center}.cn-tok small{opacity:.6}
.cn-ico{border-radius:50%;object-fit:cover;flex:none;background:rgba(255,255,255,.08)}
.cn-ico0{display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:10px}
.cn-chain{font-size:10px;padding:0 5px;border-radius:6px;background:rgba(66,165,245,.15);color:#90caf9}
.cn-mut{opacity:.6}.cn-up{color:#26a69a}.cn-dn{color:#ef5350}.cn-warn{color:#ffb300}
.cn-star{background:none;border:0;color:#999;cursor:pointer;font-size:14px}.cn-star.on{color:#ffca28}
.cn-badge{display:inline-flex;gap:3px;align-items:center;padding:1px 7px;border-radius:10px;font-size:10.5px;font-weight:600;border:1px solid transparent}
.cn-safe{background:rgba(38,166,154,.18);color:#4db6ac;border-color:rgba(38,166,154,.4)}
.cn-caution{background:rgba(255,179,0,.15);color:#ffca28;border-color:rgba(255,179,0,.35)}
.cn-danger{background:rgba(239,83,80,.16);color:#ef5350;border-color:rgba(239,83,80,.4)}
.cn-honeypot{background:rgba(171,71,188,.22);color:#ce93d8;border-color:rgba(171,71,188,.5)}
.cn-unknown{background:rgba(255,255,255,.06);color:#aaa}
.cn-big{font-size:13px;padding:4px 10px}
.cn-meter{display:inline-flex;align-items:center;gap:4px;min-width:64px;justify-content:flex-end}
.cn-meter i{display:inline-block;height:5px;border-radius:3px;max-width:40px;flex:none}
.cn-meter b{font-weight:600;min-width:20px;text-align:right}
.cn-imb{display:block;height:3px;background:rgba(239,83,80,.6);border-radius:2px;margin-top:2px}.cn-imb i{display:block;height:3px;background:#26a69a;border-radius:2px}
.cn-lbl{font-size:10.5px;opacity:.85}
.cn-empty,.cn-pad{padding:8px}
.cn-drawer{width:min(560px,48%);flex:none;overflow:hidden;display:flex;flex-direction:column;border-radius:10px;border:1px solid rgba(255,255,255,.1);background:linear-gradient(160deg,rgba(30,36,44,.92),rgba(18,22,28,.92));backdrop-filter:blur(14px);box-shadow:0 8px 30px rgba(0,0,0,.35)}
.cn-drawer.cn-full{width:100%}
.cn-dhead{display:flex;gap:8px;align-items:center;padding:8px;border-bottom:1px solid rgba(255,255,255,.07);flex-wrap:wrap}
.cn-dtitle{flex:1;min-width:180px}.cn-dprice{text-align:right;font-size:14px;font-weight:600}
.cn-dacts{display:flex;gap:4px}
.cn-addr{font-size:11px;opacity:.8}
.cn-srcline{display:flex;gap:4px;flex-wrap:wrap;align-items:center;padding:2px 8px 4px}
.cn-links{display:flex;gap:8px;flex-wrap:wrap;padding:4px 8px}
.cn-lnk{color:#80cbc4;text-decoration:none;font-size:11.5px}.cn-lnk:hover{text-decoration:underline}
.cn-dtabs{display:flex;gap:2px;padding:0 6px;border-bottom:1px solid rgba(255,255,255,.07);flex-wrap:wrap}
.cn-dtabs button{background:none;border:0;border-bottom:2px solid transparent;color:inherit;padding:5px 8px;cursor:pointer;opacity:.7;font:inherit}
.cn-dtabs button.on{opacity:1;border-bottom-color:#26a69a;font-weight:600}
.cn-dbody{flex:1;overflow:auto;padding:8px;min-height:0}
.cn-dbody h4,.cn-set h4{margin:10px 0 4px;font-size:12px}
.cn-gates{background:rgba(239,83,80,.1);border:1px solid rgba(239,83,80,.35);border-radius:8px;padding:6px 8px;color:#ef9a9a}.cn-gates ul{margin:3px 0 0 16px;padding:0}
.cn-pass{background:rgba(38,166,154,.1);border:1px solid rgba(38,166,154,.3);border-radius:8px;padding:5px 8px;color:#80cbc4}
.cn-stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:5px;margin:7px 0}
.cn-stat{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06);border-radius:8px;padding:5px 7px;display:flex;flex-direction:column}.cn-stat small{opacity:.6;font-size:10px}
.cn-win,.cn-parts,.cn-sec,.cn-hold,.cn-find{width:100%;border-collapse:collapse}
.cn-win td,.cn-win th{padding:3px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.05)}.cn-win td:first-child{text-align:left;opacity:.7}
.cn-parts td,.cn-sec td,.cn-hold td,.cn-hold th,.cn-find td{padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.05);vertical-align:top}
.cn-parts td:nth-child(2){text-align:right;width:40px;font-weight:600}
.cn-scores details{background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.06);border-radius:8px;margin:5px 0;padding:3px 7px}.cn-scores summary{cursor:pointer;padding:3px 0}
.cn-risks{margin:4px 0 0 16px;padding:0}
.cn-find tr{cursor:pointer}.cn-find tr:hover{background:rgba(255,255,255,.04)}
.cn-sev{font-size:10px;text-transform:uppercase;font-weight:700}
.cn-ex{display:block;white-space:pre-wrap;word-break:break-all;opacity:.85;font-size:10.5px;margin-top:2px;background:rgba(0,0,0,.25);padding:2px 4px;border-radius:4px}
.cn-codebar{display:flex;gap:6px;align-items:center;margin:6px 0}.cn-codebar select{max-width:100%}
.cn-code{font:11px/1.45 ui-monospace,Consolas,monospace;background:rgba(0,0,0,.3);border-radius:8px;padding:4px 0;max-height:420px;overflow:auto;white-space:pre}
.cn-ln i{display:inline-block;width:42px;text-align:right;padding-right:8px;opacity:.35;font-style:normal;user-select:none}
.cn-ln.hl{background:rgba(255,179,0,.12)}.cn-ln.hl.cn-dn{background:rgba(239,83,80,.16);color:inherit}.cn-ln.hl.cn-warn{color:inherit}
.cn-tfs{margin-bottom:6px}
.cn-chart{display:block;border-radius:8px;margin:4px 0}
.cn-soc{padding:4px 0}
.cn-spark{vertical-align:middle}
.cn-spin{display:inline-block;width:9px;height:9px;border:2px solid rgba(255,255,255,.25);border-top-color:#26a69a;border-radius:50%;animation:cnspin .8s linear infinite;margin-right:4px;vertical-align:-1px}
@keyframes cnspin{to{transform:rotate(360deg)}}
.cn-set{overflow:auto}.cn-row{display:flex;gap:6px;align-items:center;margin:4px 0;flex-wrap:wrap}.cn-row input[type=password]{flex:1;min-width:200px}
@media (max-width:900px){.cn-lists{grid-template-columns:1fr}.cn-drawer:not(.cn-full){position:absolute;right:6px;top:6px;bottom:6px;width:calc(100% - 12px);z-index:5}.cn-main{position:relative}}
`;

const RIBBON = `
<div class="rgroup"><div class="rrow">
  <button class="rbig" data-coin="scanner" title="DEX token scanner: trending, new pairs, search, watchlist with safety, momentum and hold scores"><span>🪙</span>Scanner</button>
  <button class="rbig" data-coin="trending" title="Trending tokens (DexScreener boosts + GeckoTerminal trending pools)"><span>🔥</span>Trending</button>
  <button class="rbig" data-coin="new" title="Newest token profiles and pools"><span>✨</span>New pairs</button>
</div><div class="rcap">Scan</div></div>
<div class="rgroup"><div class="rrow">
  <button class="rbig" data-coin="check" title="Deep anti-honeypot check of any token address: simulation, taxes, owner powers, LP, holders, verified code"><span>🛡</span>Token check</button>
  <button class="rbig" data-coin="watchlist" title="Your starred tokens"><span>★</span>Watchlist</button>
</div><div class="rcap">Deep check</div></div>
<div class="rgroup"><div class="rrow">
  <button class="rbig" data-coin="settings" title="DEXTools key, scan depth, refresh, live source status"><span>⚙</span>Settings</button>
</div><div class="rcap">Setup</div></div>
<div class="rgroup"><div class="rrow" style="max-width:220px;font-size:11px;opacity:.7;line-height:1.3;padding:4px 6px">Screening scores, not financial advice. Meme coins are high risk. Never trades or connects a wallet.</div><div class="rcap">Note</div></div>`;

export function mountCoin(): void {
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const reg = (key: string, title: string, build: (b: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build } }));
  reg('coin-scanner', '🪙 Coin scanner — DEX tokens, anti-honeypot deep scan, safety / momentum / hold scores', buildScanner);
  reg('coin-check', '🛡 Token check — deep anti-honeypot scan', buildCheck);
  reg('coin-settings', '⚙ Coin settings', buildSettings);
  const open = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  pane.innerHTML = RIBBON;
  pane.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-coin]');
    if (!b) return;
    const k = b.dataset.coin;
    if (k === 'check') return open('coin-check');
    if (k === 'settings') return open('coin-settings');
    if (k === 'trending' || k === 'new' || k === 'watchlist') {
      const changed = cfg.mode !== k;
      cfg.mode = k;
      saveCfg();
      for (const v of views) if (v.kind === 'scanner') v.body.querySelectorAll<HTMLElement>('[data-mode]').forEach((x) => x.classList.toggle('on', x.dataset.mode === cfg.mode));
      open('coin-scanner');
      if (changed || !order.length) void runScan();
      return;
    }
    open('coin-scanner');
  });
}
