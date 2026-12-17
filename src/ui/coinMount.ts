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
 * Screening scores, not financial advice. This module never trades or signs: its drawer buttons hand a token to the
 * other Coin modules (Pump analysis, Trade, Paper, Sell test, Whales, Explorer), and real trades there always need the
 * user's wallet approval.
 *  - Motion (src/ui/coinMotion.ts helpers): skeleton / shimmer while loading, radar + progress ring on the deep-scan
 *    counter, row enter, price flash, score bars from 0 with count-up, sparkline draw-in, badge pulse (Honeypot /
 *    Danger) and glow (Safe), drawer slide-in with staggered sections, FLIP reordering of the ranked lists, and the
 *    token check's safety gauge and ticking checklist. Transform / opacity only; prefers-reduced-motion turns it off.
 *  - Ribbon "Tour": the animated Coin tour (src/ide/tours.ts COIN_TOUR), offered once on the first Coin visit.
 * Events: listens to 'trademax:coin-open' {chainId, address, tab?} (opens the token in the scanner drawer, on a drawer
 * tab such as 'security' when given); dispatches
 * 'trademax:coin-analyze' {chainId, address, pairAddress, mode:'pump'}, 'trademax:coin-chart' {chainId, address, pairAddress},
 * 'trademax:coin-trade' {chainId, address},
 * 'trademax:explorer-prefill' {mode:'scan', input, chainId} and 'trademax:coin-action' {action:'paper-buy' |
 * 'sell-test' | 'track-whales', chainId, address} (plus 'trademax:mini-open' of the matching window).
 * Settings: localStorage `trademax.coin.v1`; watchlist `trademax.coin.watch.v1`.
 *
 * Usage (main.ts): mountCoin();
 */
import { cachedScan, cgDiscover, clankerNew, coinrankingLists, deepScan, dexCto, dextoolsHot, forgetScan, dexProfiles, dexSearch, dexTokens, gtDexPools, gtOhlcv, gtPools, hostStatus, jupTokens, resolveTokens, scanKey, solUsd, zoraNew, type DeepScan } from '../coin/api';
import { curveText } from '../coin/pumpfun';
import { noteCoins } from '../coin/universe';
import { coinPerp } from '../perps/coinCheck';
import { dexMove } from '../coin/moveWatch';
import { HUNT_TIER_TEXT, HuntTape, huntScore, huntText, type HuntScore } from '../coin/hunter';
import { notifyOut } from '../notify/outbox';
import { radarScoreOf } from './coinRadarMount';
import { CR_LISTS, CR_MAX_LISTS, crListsOf, crTtlMs, mergeHits, noteOrigins, SOURCE_DEFS, sourceDef, sourceOn, type ScanMode, type SourceHit, type SourceId } from '../coin/sources';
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
import { COIN_TOUR, offerCoinTourOnce, runTour } from '../ide/tours';
import { changedChecks, countValue, expectedProviders, flipDeltas, gaugeGeometry, MotionMemory, phaseDelay, ringOffset, securityChecklist, type CheckState, type RowMotion } from './coinMotion';

// ── Settings / storage ─────────────────────────────────────────────────────

type Mode = 'trending' | 'new' | 'launchpads' | 'search' | 'watchlist';
type LpView = 'all' | 'curve' | 'migrated';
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
  /** Coinranking lists to read (coin/sources.ts CR_LISTS). */
  crLists: string[];
  sortK: string;
  sortDir: 1 | -1;
  /** Discovery sources switched on / off (coin/sources.ts SOURCE_DEFS; missing = the source's default). */
  src: Partial<Record<SourceId, boolean>>;
  /** Launchpads mode: all tokens, only those still on a bonding curve, or only migrated ones. */
  lpView: LpView;
  /** Show only 3X Hunter "3X watch" / "Building" coins. */
  huntOnly: boolean;
  /** Notify (outbox: desktop / Telegram / WhatsApp as configured) when a safe coin enters "3X watch". */
  huntAlert: boolean;
}
const KEY = 'trademax.coin.v1';
const WKEY = 'trademax.coin.watch.v1';
const DEF: Cfg = { mode: 'trending', chain: '', q: '', minLiq: 5000, safeOnly: false, auto: false, autoSec: 90, deepN: 24, dextoolsPlan: 'trial', crLists: [], sortK: 'vol', sortDir: -1, src: {}, lpView: 'all', huntOnly: false, huntAlert: true };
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
// Other windows (Pump radar ★, Auto pipeline) write trademax.coin.watch.v1 too, so the in-memory list is re-read from
// storage before every change and on render (cheap: parsed only when the stored text changed) — never overwritten stale.
let watch: WItem[] = [];
let watchRaw: string | null | undefined;
function syncWatch(): WItem[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(WKEY);
  } catch {
    return watch;
  }
  if (raw === watchRaw) return watch;
  watchRaw = raw;
  try {
    const v = JSON.parse(raw ?? '[]') as WItem[];
    watch = Array.isArray(v) ? v.filter((x) => x && typeof x.chainId === 'string' && typeof x.address === 'string') : [];
  } catch {
    watch = [];
  }
  return watch;
}
syncWatch();
const saveWatch = () => {
  try {
    const raw = JSON.stringify(watch);
    localStorage.setItem(WKEY, raw);
    watchRaw = raw;
  } catch {
    /* full */
  }
};
const inWatch = (chainId: string, address: string) => syncWatch().some((w) => w.chainId === chainId && w.address.toLowerCase() === address.toLowerCase());
function toggleWatch(p: TokenPair) {
  syncWatch();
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
  /** Date.now() when the current deep scan started (live provider ticks in Token check). */
  scanStart?: number;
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
  huntTape.note(key, p);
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
    r.scanStart = Date.now();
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
    if (cfg.mode === 'trending' || cfg.mode === 'new' || cfg.mode === 'launchpads') {
      pairs = await discover(cfg.mode, ch);
      noteCoins(pairs);
    } else if (cfg.mode === 'search') {
      if (!cfg.q.trim()) {
        status = 'Type a name, symbol or address to search.';
        order = [];
        return;
      }
      pairs = bestPairs(await dexSearch(cfg.q)).filter((p) => matchChain(p.chainId));
    } else {
      pairs = bestPairs(await dexTokens(syncWatch())).filter((p) => matchChain(p.chainId));
      if (!watch.length) status = 'Watchlist is empty: star tokens (☆) to add them.';
    }
    const lp = cfg.mode === 'launchpads';
    // Bonding-curve tokens have no pool liquidity yet: the liquidity floor would hide every launch.
    const minLiq = cfg.mode === 'watchlist' || cfg.mode === 'search' || lp ? 0 : cfg.minLiq;
    pairs = pairs
      .filter((p) => p.liquidityUsd >= minLiq)
      .sort((a, b) => (lp ? (b.createdAt || 0) - (a.createdAt || 0) : b.vol.h24 - a.vol.h24))
      .slice(0, lp ? 150 : 100);
    order = pairs.map((p) => upsert(p).key);
    // Deep-scan the most active tokens first (rate-limit friendly), the rest on demand.
    for (const k of order.slice(0, cfg.deepN)) enqueue(k);
    const n = order.length;
    if (!status.startsWith('Watchlist') && !status.startsWith('All sources')) status = n ? `${n} tokens · deep-scanning the top ${Math.min(n, cfg.deepN)} ${lp ? 'newest' : 'by volume'}` : 'No tokens matched (try another chain or a lower minimum liquidity).';
  } catch (e) {
    status = `Scan failed: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    loading = false;
    schedule();
  }
}

// ── Discovery sources (DexScreener, GeckoTerminal, Jupiter, CoinGecko, pump.fun, Zora, Clanker, four.meme) ──

/** Outcome per source of the last discovery scan, for the scanner's "Feeds" status line. */
const srcRun = new Map<SourceId, { ok: boolean; n: number; error?: string }>();
let srcRunMode: Mode | undefined;
let solPx = 0;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Every source that is switched on and serves this mode, run in parallel, then resolved through DexScreener. */
async function discover(mode: ScanMode, ch: string | undefined, track = true): Promise<TokenPair[]> {
  const on = (id: SourceId) => sourceOn(id, cfg.src) && sourceDef(id).modes.includes(mode);
  const refs: TokenRef[] = [];
  const gt: TokenPair[] = [];
  const hits: SourceHit[] = [];
  const origins = new Map<string, Set<string>>();
  const addRefs = (label: string, rs: TokenRef[]) => {
    const f = rs.filter((r) => matchChain(r.chainId));
    refs.push(...f);
    noteOrigins(origins, label, f);
    return f.length;
  };
  const addGt = (label: string, ps: TokenPair[]) => {
    const f = ps.filter((p) => matchChain(p.chainId));
    gt.push(...f);
    noteOrigins(origins, label, f);
    return f.length;
  };
  const addHits = (hs: SourceHit[]) => {
    const f = hs.filter((h) => matchChain(h.chainId));
    hits.push(...f);
    for (const h of f) noteOrigins(origins, h.origin, [h]);
    return f.length;
  };
  const both = async <T,>(a: Promise<T[]>, b: Promise<T[]>): Promise<T[]> => {
    const [x, y] = await Promise.allSettled([a, b]);
    if (x.status === 'rejected' && y.status === 'rejected') throw x.reason;
    return [...(x.status === 'fulfilled' ? x.value : []), ...(y.status === 'fulfilled' ? y.value : [])];
  };
  const sol = solUsd().then((p) => (p > 0 ? (solPx = p) : solPx), () => solPx);
  const jobs: Array<[SourceId, () => Promise<number>]> = [];
  if (on('dexscreener')) jobs.push(['dexscreener', async () => addRefs('DexScreener', mode === 'trending' ? await both(dexProfiles('boosts-top'), dexProfiles('boosts-latest')) : await dexProfiles('profiles'))]);
  if (on('geckoterminal')) jobs.push(['geckoterminal', async () => addGt('GeckoTerminal', await gtPools(mode === 'trending' ? 'trending' : 'new', ch))]);
  if (on('dexcto')) jobs.push(['dexcto', async () => addRefs('DexScreener CTO', await dexCto())]);
  if (on('jupiter') && matchChain('solana'))
    jobs.push(['jupiter', async () => addHits(mode === 'trending' ? await jupTokens('toptrending', '1h', 50) : mode === 'new' ? await jupTokens('recent') : await both(jupTokens('recent'), jupTokens('toptrending', '1h', 100).then((hs) => hs.filter((h) => h.launchpad))))]);
  if (on('coingecko')) jobs.push(['coingecko', async () => addHits(await cgDiscover())]);
  if (on('zora') && matchChain('base')) jobs.push(['zora', async () => addHits(await zoraNew())]);
  if (on('coinranking')) jobs.push(['coinranking', async () => addHits((await coinrankingLists(crListsOf(cfg.crLists))).filter((h) => matchChain(h.chainId)))]);
  // DEXTools only with the user's own key (paid API); without one the source is skipped, not failed.
  if (on('dextools') && dextoolsKey()) jobs.push(['dextools', async () => addHits(await dextoolsHot(cfg.chain ? [cfg.chain] : ['solana', 'ethereum', 'bsc', 'base'], dextoolsKey(), cfg.dextoolsPlan))]);
  if (on('clanker') && matchChain('base')) jobs.push(['clanker', async () => addHits(await clankerNew())]);
  if (on('gtlaunch') && matchChain('bsc'))
    jobs.push(['gtlaunch', async () => {
      const ps = await gtDexPools('bsc', 'four-meme');
      gt.push(...ps);
      return addHits(ps.map((p) => ({ chainId: p.chainId, address: p.address, origin: 'four.meme', launchpad: 'four.meme', links: [] })));
    }]);
  if (track) srcRunMode = mode;
  if (!jobs.length) {
    if (!track) return [];
    srcRun.clear();
    status = 'All sources for this mode are off (or not on the chosen chain): switch some on under ⚙ Sources.';
    return [];
  }
  const res = await Promise.allSettled(jobs.map(([, run]) => run()));
  if (track) srcRun.clear();
  if (track) res.forEach((r, i) => srcRun.set(jobs[i][0], r.status === 'fulfilled' ? { ok: true, n: r.value } : { ok: false, n: 0, error: errText(r.reason) }));
  const hitRefs: TokenRef[] = hits.map((h) => ({ chainId: h.chainId, address: h.address, links: [] }));
  const pairs = await resolveTokens(dedupeRefs([...hitRefs, ...refs]).slice(0, 240), gt);
  return mergeHits(pairs, hits, origins, await sol);
}

/** "Feeds:" line: each active source of the shown mode with its live / failed state and token count. */
function feedDots(): string {
  if (cfg.mode !== srcRunMode || !(cfg.mode === 'trending' || cfg.mode === 'new' || cfg.mode === 'launchpads')) return '';
  const items = [...srcRun].map(([id, s]) => {
    const d = sourceDef(id);
    const ok = s.ok;
    const tip = `${d.label}: ${ok ? `${s.n} tokens` : s.error ?? 'failed'} (${d.host})`;
    return `<span class="cn-dot ${ok ? 'ok' : 'bad'}" title="${esc(tip)}">${esc(d.label)}${ok ? ` ${s.n}` : ''}</span>`;
  });
  if (cfg.mode === 'trending' && sourceOn('dextools', cfg.src) && !dextoolsKey()) items.push(`<span class="cn-dot" title="DEXTools needs your own API key: Coin → Settings → API keys">DEXTools · add key</span>`);
  return items.length ? `<span class="cn-dots" data-feeds><small class="cn-mut">Feeds:</small>${items.join('')}</span>` : '';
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
const MOVE_TXT = { pumping: '🚀 Pump', preparing: '🔥 Pre-pump', dumping: '📉 Dump', weakening: '⚠ Pre-fall', none: '' } as const;
function moveCell(p: TokenPair): string {
  const m = dexMove(p);
  return m.label === 'none' ? '<td class="cn-mut">·</td>' : `<td class="cn-mv cn-mv-${m.label}" title="${esc(m.reasons.join(' · '))}">${MOVE_TXT[m.label]} <small>${m.score}</small></td>`;
}

/** Perps chip in the detail link row: long / short market on Hyperliquid and its phase-1 status (read-only). */
function fillPerp(dr: HTMLElement, p: TokenPair): void {
  const el = dr.querySelector<HTMLElement>('.cn-perp');
  if (!el) return;
  void coinPerp({ chainId: p.chainId, address: p.address, symbol: p.symbol, name: p.name, priceUsd: p.priceUsd, liq: p.liquidityUsd, createdAt: p.createdAt })
    .then((r) => {
      if (!el.isConnected) return;
      el.className = `cn-perp cn-perp-${r.status}`;
      el.title = r.title;
      el.innerHTML = r.url ? `<a class="cn-lnk" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">📉 ${esc(r.text)} ↗</a>` : `📉 ${esc(r.text)}`;
    })
    .catch(() => {
      if (el.isConnected) (el.textContent = '📉 Perp: check failed'), (el.title = 'Hyperliquid could not be reached');
    });
}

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
// ── Motion ─────────────────────────────────────────────────────────────────

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const now = () => performance.now();
/** Durations (ms) shared by the CSS below. */
const MS = { enter: 420, stagger: 16, bar: 650, flash: 900, pop: 520, count: 650, pulse: 1800, glow: 3200, draw: 700, drawer: 700, tab: 260 };
/** Count-up attributes for a number that changed `age` ms ago from `from` (the ticker below animates them). */
const cu = (from: number, to: number, age: number, on: boolean) => (on && age < MS.count && from !== to ? ` data-cu="${from}" data-cu-to="${to}" data-cu-at="${(now() - age).toFixed(0)}"` : '');
/** Sets the phase of the looping badge animations (pulse / glow) on a freshly written container, so they stay in step across repaints. */
const syncLoops = (el: HTMLElement) => {
  const t = now();
  el.style.setProperty('--php', `${-Math.round(t % MS.pulse)}ms`);
  el.style.setProperty('--phg', `${-Math.round(t % MS.glow)}ms`);
};

let tickRaf = 0;
/** One rAF loop for every count-up in every Coin view: writes text only (no layout reads), stops when all are done. */
function startTicker(): void {
  if (tickRaf || reduced()) return;
  const frame = () => {
    tickRaf = 0;
    const t = now();
    let left = 0;
    const roots: HTMLElement[] = [...views].map((v) => v.body).filter((b) => b.isConnected);
    for (const root of roots) {
      for (const el of root.querySelectorAll<HTMLElement>('[data-cu]')) {
        const from = Number(el.dataset.cu);
        const to = Number(el.dataset.cuTo);
        const at = Number(el.dataset.cuAt);
        const el2 = t - at;
        if (!(el2 < MS.count) || !Number.isFinite(from) || !Number.isFinite(to)) {
          el.textContent = String(to);
          el.removeAttribute('data-cu');
          continue;
        }
        el.textContent = String(countValue(from, to, Math.max(0, el2), MS.count));
        left++;
      }
    }
    if (left) tickRaf = requestAnimationFrame(frame);
  };
  tickRaf = requestAnimationFrame(frame);
}

const badge = (r: Row, s: Scored, m?: RowMotion, countUp = false) => {
  if (r.scanning && !r.scan) return '<span class="cn-badge cn-unknown cn-shim"><i class="cn-spin"></i>Scanning</span>';
  const vd = s.safety.verdict;
  const [t, c] = VERDICT[vd];
  const pop = m && !reduced() ? phaseDelay(m.verdictAge, MS.pop) : '';
  const style = pop ? `--pd:${pop}` : '';
  const num = vd !== 'unknown' ? ` <b${m ? cu(m.from.safety, s.safety.score, m.scoreAge.safety, countUp) : ''}>${s.safety.score}</b>` : '';
  return `<span class="cn-badge ${c}${pop ? ' cn-pop' : ''}"${style ? ` style="${style}"` : ''} title="${esc(s.safety.gates.join(' · ') || `Safety ${s.safety.score}/100`)}">${t}${num}</span>`;
};
const meterCol = (v: number) => (v >= 70 ? '#26a69a' : v >= 45 ? '#ffb300' : '#ef5350');
/** Score meter: a 40 px track whose fill is scaled (transform), growing from the previous value when it changed. */
const bar = (v: number, title = '', from?: number, age = Infinity, countUp = false) => {
  const c = Math.max(0, Math.min(100, v));
  const grow = from !== undefined && age < MS.bar && !reduced();
  const st = `--s:${(c / 100).toFixed(3)};background:${meterCol(v)}${grow ? `;--f:${(Math.max(0, Math.min(100, from)) / 100).toFixed(3)};animation-delay:${-Math.round(age)}ms` : ''}`;
  return `<span class="cn-meter"${title ? ` title="${esc(title)}"` : ''}><i class="cn-trk"><u class="${grow ? 'cn-grow' : ''}" style="${st}"></u></i><b${from !== undefined ? cu(Math.round(from), Math.round(v), age, countUp) : ''}>${Math.round(v)}</b></span>`;
};
function spark(p: TokenPair, drawDelay?: number): string {
  const v = pathFromChanges(p);
  if (v.length < 2) return '';
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  const W = 70;
  const H = 20;
  const pts = v.map((x, i) => `${((i / (v.length - 1)) * W).toFixed(1)},${(H - 2 - ((x - lo) / (hi - lo || 1)) * (H - 4)).toFixed(1)}`).join(' ');
  const col = p.chg.h24 >= 0 ? '#26a69a' : '#ef5350';
  const draw = drawDelay !== undefined ? ` pathLength="1" class="cn-draw" style="animation-delay:${Math.round(drawDelay)}ms"` : '';
  return `<svg class="cn-spark" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-label="24h price path"><polyline fill="none" stroke="${col}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" points="${pts}"${draw}/></svg>`;
}
const dexLabel = (p: TokenPair) => (p.dexId === 'launchpad' ? 'not on a DEX index yet' : p.dexId);
/** Row tags: launchpad (+ curve progress or where it migrated) and the discovery sources that listed it. */
function lpTags(p: TokenPair): string {
  const c = p.curve;
  const lp = p.launchpad ? `<span class="cn-lp${c?.complete ? ' mig' : ''}" title="${esc(`${p.launchpad}: ${curveText(c) || 'launchpad token'}${p.creator ? ` · creator ${p.creator}` : ''}`)}">🎉 ${esc(p.launchpad)}${c ? ` · ${c.complete ? `→ ${esc(c.migratedTo ?? 'migrated')}` : c.progress !== undefined ? `${Math.round(c.progress)}%` : 'curve'}` : ''}</span>` : '';
  const src = (p.origins ?? []).filter((o) => o !== p.launchpad).slice(0, 2);
  return lp + (src.length ? `<span class="cn-srct" title="${esc(`Listed by: ${(p.origins ?? []).join(', ')}`)}">${src.map(esc).join(' · ')}</span>` : '');
}
/** Drawer block for launchpad tokens: curve progress, migration, creator, who listed it. */
function lpBox(p: TokenPair): string {
  if (!p.launchpad && !p.origins?.length) return '';
  const c = p.curve;
  const pr = c && !c.complete && c.progress !== undefined ? Math.round(c.progress) : undefined;
  const curve = !c ? '' : c.complete ? `<span class="cn-up">✔ Migrated${c.migratedTo ? ` → ${esc(c.migratedTo)}` : ''}</span>${c.migratedAt ? ` <small class="cn-mut">${esc(new Date(c.migratedAt).toLocaleString())}</small>` : ''}` : `<span>On bonding curve${pr !== undefined ? ` <span class="cn-curve" title="Estimated from the market cap (pump.fun standard curve)"><i style="width:${pr}%"></i></span> ${pr}% <small class="cn-mut">(estimate)</small>` : ''} · not migrated</span>`;
  const who = p.creator ? `<span>Creator <code class="cn-addr" title="${esc(p.creator)}">${esc(short(p.creator))}</code> <button class="cn-mini" data-copy="${esc(p.creator)}" title="Copy creator address">⧉</button></span>` : '';
  const note = p.launchpad === 'pump.fun' && c && !c.complete ? '<small class="cn-mut">Jupiter routes pump.fun bonding-curve tokens, so 💱 Trade can quote a buy before migration; selling back depends on the curve and its liquidity — run 🧪 Sell test first.</small>' : '';
  return `<div class="cn-lpbox">${p.launchpad ? `<b>🎉 ${esc(p.launchpad)}</b>` : ''}${curve}${who}${p.origins?.length ? `<span class="cn-mut">Listed by: ${p.origins.map(esc).join(', ')}</span>` : ''}${note}</div>`;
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
  /** Motion state: row change memory, last written HTML (unchanged parts are not rewritten), drawer / tab open times. */
  mem: MotionMemory;
  listsHtml?: string;
  tableHtml?: string;
  statusHtml?: string;
  dAt?: number;
  tabAt?: number;
  /** Token check: last checklist / provider states (ticks animate on change) and the gauge's shown score. */
  ckKey?: string;
  ckSig?: string;
  checks?: Map<string, CheckState>;
  provs?: Map<string, string>;
  gaugeScore?: number;
  gaugeKey?: string;
  liveTimer?: number;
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
  ['launchpads', '🎉 Launchpads'],
  ['search', '🔎 Search'],
  ['watchlist', '★ Watchlist'],
];
const chainOptions = (sel: string, all = 'All chains') => `<option value="">${all}</option>` + CHAINS.map((c) => `<option value="${c.id}"${c.id === sel ? ' selected' : ''}>${esc(c.label)}</option>`).join('');
const NOTE_TEXT = 'Screening scores, not financial advice. Meme coins are high risk. Real trades always need your wallet’s approval.';
const NOTE = `<div class="cn-note">⚠ ${NOTE_TEXT}</div>`;
const LP_NOTE = `<div class="cn-note cn-lpnote" hidden>⚠ <b>Launchpad tokens (pump.fun, LaunchLab, Meteora DBC, four.meme, Clanker, Zora…) are extremely high risk:</b> most go to zero within hours, many launches are bundled or sniped by the dev, and a bonding-curve token may not be sellable through every route. Run the deep scan and the 🧪 Sell test first. Jupiter routes pump.fun bonding-curve tokens, so Trade can quote them before migration; every real trade still needs your wallet’s approval.</div>`;
/** Status line: a persistent radar + progress ring (so its transition runs) and the text. */
const RING_C = 2 * Math.PI * 8;
const STATUS = `<div class="cn-status"><span class="cn-radar" aria-hidden="true"><svg viewBox="0 0 20 20"><circle class="cn-rtrk" cx="10" cy="10" r="8"/><circle class="cn-rfill" cx="10" cy="10" r="8" style="stroke-dasharray:${RING_C.toFixed(2)};stroke-dashoffset:${RING_C.toFixed(2)}"/></svg><i></i></span><span class="cn-stxt"></span></div>`;

function scannerShell(v: View) {
  v.body.innerHTML = `<div class="cn-root">
<div class="cn-bar">
  <div class="cn-seg">${MODES.map(([m, t]) => `<button data-mode="${m}" class="${cfg.mode === m ? 'on' : ''}">${t}</button>`).join('')}</div>
  <select data-k="chain" title="Chain">${chainOptions(cfg.chain)}</select>
  <input data-k="q" type="search" placeholder="Name, symbol or address…" value="${esc(cfg.q)}" spellcheck="false">
  <select data-k="minLiq" title="Minimum liquidity (trending / new)">${[0, 1000, 5000, 10000, 25000, 50000, 100000, 250000].map((n) => `<option value="${n}"${n === cfg.minLiq ? ' selected' : ''}>Liq ≥ ${n ? usd(n) : '$0'}</option>`).join('')}</select>
  <select data-k="lpView" title="Launchpad tokens: all, still on the bonding curve, or migrated"${cfg.mode === 'launchpads' ? '' : ' hidden'}>${(
    [
      ['all', 'All launches'],
      ['curve', 'On curve'],
      ['migrated', 'Migrated'],
    ] as Array<[LpView, string]>
  )
    .map(([k, l]) => `<option value="${k}"${cfg.lpView === k ? ' selected' : ''}>${l}</option>`)
    .join('')}</select>
  <label class="cn-chk"><input type="checkbox" data-k="safeOnly"${cfg.safeOnly ? ' checked' : ''}>Safe only</label>
  <label class="cn-chk" title="Only coins the 3X Hunter rates 3X watch or Building"><input type="checkbox" data-k="huntOnly"${cfg.huntOnly ? ' checked' : ''}>🎯 3X only</label>
  <label class="cn-chk" title="Notify when a coin with a clean safety scan enters 3X watch (once per coin per 2 h)"><input type="checkbox" data-k="huntAlert"${cfg.huntAlert ? ' checked' : ''}>3X alerts</label>
  <label class="cn-chk" title="Refresh every ${cfg.autoSec}s while this window is open"><input type="checkbox" data-k="auto"${cfg.auto ? ' checked' : ''}>Auto</label>
  <button class="cn-mini" data-act="sources" title="Switch discovery sources on / off (Coin settings)">⚙ Sources</button>
  <button class="cn-go" data-act="scan">Scan</button>
</div>
${NOTE}
${LP_NOTE}
${STATUS}
<div class="cn-results"><div class="cn-prog" aria-hidden="true"><i></i></div><div class="cn-lists"></div>
<div class="cn-main"><div class="cn-tablewrap"></div><div class="cn-drawer" hidden></div></div></div>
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
${STATUS}
<div class="cn-ckhead" hidden>
  <div class="cn-gauge" title="Safety score 0–100 from every provider and the code scan (a screen, not a guarantee)"><svg viewBox="0 0 120 72" aria-hidden="true"><defs><linearGradient id="cnGg" x1="0" x2="1"><stop offset="0" stop-color="#ef5350"/><stop offset=".5" stop-color="#ffb300"/><stop offset="1" stop-color="#26a69a"/></linearGradient></defs>
    <path class="cn-gtrk" d="M12 64 A48 48 0 0 1 108 64" pathLength="100"/><path class="cn-garc" d="M12 64 A48 48 0 0 1 108 64" pathLength="100"/>
    <g class="cn-gndl"><line x1="60" y1="64" x2="60" y2="24"/><circle cx="60" cy="64" r="4.5"/></g></svg>
    <div class="cn-gval"><b>—</b><small>Safety</small></div><div class="cn-gverd cn-badge cn-unknown">Waiting</div></div>
  <div class="cn-ckcol"><div class="cn-ckprov"></div><ul class="cn-cklist"></ul></div>
</div>
<div class="cn-main"><div class="cn-drawer cn-full" hidden></div></div>
</div>`;
}

// ── 3X Hunter (coin/hunter.ts): velocity across rescans + breadth + radar on top of the pump score ──

const huntTape = new HuntTape();
const huntCache = new Map<string, { ver: number; scanAt: number; radar?: number; h: HuntScore }>();
function huntOf(r: Row, s: Scored): HuntScore {
  const radar = radarScoreOf(r.pair.chainId, r.pair.address);
  const scanAt = r.scan?.at ?? 0;
  const c = huntCache.get(r.key);
  if (c && c.ver === r.ver && c.scanAt === scanAt && c.radar === radar) return c.h;
  const h = huntScore({ pair: r.pair, snaps: huntTape.get(r.key), candles: r.candlesTf === '1h' || r.candlesTf === 'hour' ? r.candles : undefined, sec: r.scan?.security, safety: r.scan ? { verdict: s.safety.verdict, gates: s.safety.gates } : undefined, radar });
  huntCache.set(r.key, { ver: r.ver, scanAt, radar, h });
  if (huntCache.size > 1000) huntCache.delete(huntCache.keys().next().value as string);
  return h;
}
const huntAlerted = new Map<string, number>();
/** A coin with a clean safety scan that enters "3X watch" → one notification per coin per 2 hours. */
function huntAlert(r: Row, s: Scored, h: HuntScore): void {
  if (!cfg.huntAlert || h.tier !== '3x-watch' || s.safety.verdict !== 'safe') return;
  const now = Date.now();
  if (now - (huntAlerted.get(r.key) ?? 0) < 2 * 3_600_000) return;
  huntAlerted.set(r.key, now);
  const p = r.pair;
  const body = `${p.symbol} (${chainOf(p.chainId).label}) · cap ${usd(p.mcap || p.fdv)} · liq ${usd(p.liquidityUsd)} — ${huntText(h)}`;
  try {
    notifyOut({ kind: 'strategy', source: 'Coin 3X hunter', title: `3X watch · ${p.symbol} ${h.score}/100`, body, status: 'ALERT', symbol: p.symbol, ts: now, dedupeKey: `hunt:${r.key}:${Math.floor(now / 7_200_000)}` });
  } catch {
    /* outbox unavailable */
  }
  fire('trademax:coin-hunt-alert', { chainId: p.chainId, address: p.address, symbol: p.symbol, score: h.score, text: body });
}
const huntCell = (h: HuntScore) => `<span class="cn-hunt cn-hunt-${h.tier}" title="${esc(huntText(h))}"><b>${h.score}</b><small>${HUNT_TIER_TEXT[h.tier]}${h.velocity ? ` · ×${(Math.round(h.velocity.mcapX * 100) / 100).toFixed(2)}` : ''}</small></span>`;

const SORTS: Record<string, (s: Scored) => number | string> = {
  hunt: (s) => huntCache.get(scanKey(s.pair.chainId, s.pair.address))?.h.score ?? -1,
  sym: (s) => s.pair.symbol.toLowerCase(),
  price: (s) => s.pair.priceUsd,
  m5: (s) => s.pair.chg.m5,
  h1: (s) => s.pair.chg.h1,
  h6: (s) => s.pair.chg.h6,
  h24: (s) => s.pair.chg.h24,
  move: (s) => { const m = dexMove(s.pair); return m.label === 'dumping' || m.label === 'weakening' ? -m.score : m.score; },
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

function setStatus(v: View, html: string, ring?: { done: number; total: number; busy: boolean; title: string }) {
  const st = v.body.querySelector<HTMLElement>('.cn-status');
  if (!st) return;
  const tx = st.querySelector<HTMLElement>('.cn-stxt');
  if (tx && v.statusHtml !== html) {
    tx.innerHTML = html;
    v.statusHtml = html;
  }
  const rd = st.querySelector<HTMLElement>('.cn-radar');
  if (!rd) return;
  rd.classList.toggle('show', !!ring);
  rd.classList.toggle('on', !!ring?.busy);
  if (ring) {
    rd.title = ring.title;
    const fill = rd.querySelector<SVGElement>('.cn-rfill');
    if (fill) fill.style.strokeDashoffset = ringOffset(ring.done, ring.total, RING_C).toFixed(2);
  }
}

/** Positions of the ranked-list items (FLIP "first"); keyed by card + token so a token in both lists is two items. */
function listPositions(li: HTMLElement): Map<string, number> {
  const m = new Map<string, number>();
  li.querySelectorAll<HTMLElement>('.cn-card').forEach((card, ci) => card.querySelectorAll<HTMLElement>('[data-pick]').forEach((el) => m.set(`${ci}|${el.dataset.pick}`, el.getBoundingClientRect().top)));
  return m;
}
function listEls(li: HTMLElement): Map<string, HTMLElement> {
  const m = new Map<string, HTMLElement>();
  li.querySelectorAll<HTMLElement>('.cn-card').forEach((card, ci) => card.querySelectorAll<HTMLElement>('[data-pick]').forEach((el) => m.set(`${ci}|${el.dataset.pick}`, el)));
  return m;
}
/** Rewrites the ranked lists only when they changed, animating moved items from their old place (FLIP) and new ones in. */
function paintLists(v: View, li: HTMLElement, html: string) {
  if (v.listsHtml === html) return;
  const animate = !reduced() && typeof HTMLElement.prototype.animate === 'function' && v.listsHtml !== undefined;
  const before = animate ? listPositions(li) : new Map<string, number>();
  li.innerHTML = html;
  v.listsHtml = html;
  if (!animate) return;
  const els = listEls(li);
  const after = new Map<string, number>([...els].map(([k, el]) => [k, el.getBoundingClientRect().top]));
  const moved = flipDeltas(before, after);
  let n = 0;
  for (const [k, el] of els) {
    const d = moved.get(k);
    if (d !== undefined) el.animate([{ transform: `translateY(${d}px)` }, { transform: 'none' }], { duration: 460, easing: 'cubic-bezier(.2,.8,.2,1)' });
    else if (!before.has(k)) el.animate([{ opacity: 0, transform: 'translateX(-10px)' }, { opacity: 1, transform: 'none' }], { duration: 380, delay: 40 * n++, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
  }
}

const SKELETON = `<div class="cn-skel" aria-label="Loading tokens">${Array.from({ length: 10 }, (_, i) => `<div class="cn-skr" style="opacity:${(1 - i * 0.075).toFixed(2)}"><i style="width:18px;border-radius:50%"></i><i style="width:${90 + ((i * 37) % 60)}px"></i><i style="width:42px"></i><i style="width:56px"></i><i style="width:70px"></i><i style="width:64px"></i><i style="width:52px"></i><i style="width:64px"></i></div>`).join('')}</div>`;
const emptyState = (html: string) => `<div class="cn-empty"><span class="cn-float" aria-hidden="true">🪙</span><div>${html}</div></div>`;

function paint(v: View) {
  if (!v.body.isConnected) return;
  let countUps = false;
  if (v.kind === 'scanner') {
    const scored = order.map((k) => rows.get(k)).filter((r): r is Row => !!r).map((r) => ({ r, s: scoredOf(r) }));
    const lists = shortlists(scored.map((x) => x.s));
    const nScanned = scored.filter((x) => x.r.scan).length;
    const busy = loading || queue.length > 0 || running > 0;
    // Lists first: FLIP reads the old positions before anything else is written this frame.
    const li = v.body.querySelector<HTMLElement>('.cn-lists');
    if (li) paintLists(v, li, listCard('⚡ Short-term trade candidates', 'Safe verdict + strong momentum (turnover, buy pressure, aligned price change, trend).', lists.trade, (s) => s.momentum.score, 'Mom') + listCard('🛡 Longer-hold candidates', 'Safe + ≥ 7 days old, ≥ $50K liquidity, real socials, steadier growth.', lists.hold, (s) => s.hold.score, 'Hold'));
    const deepTarget = Math.min(order.length, Math.max(cfg.deepN, nScanned + queue.length + running));
    setStatus(
      v,
      `${esc(status)}${order.length ? ` · ${nScanned}/${order.length} deep-scanned${queue.length || running ? ` (${queue.length + running} queued)` : ''}` : ''} ${feedDots()} ${sourceDots()}`,
      order.length || loading ? { done: nScanned, total: deepTarget || 1, busy, title: loading ? 'Loading tokens…' : `${nScanned} of ${deepTarget} deep scans done` } : undefined,
    );
    v.body.querySelector('.cn-prog')?.classList.toggle('on', busy);
    const lpOn = cfg.mode === 'launchpads';
    v.body.querySelectorAll<HTMLElement>('.cn-lpnote,[data-k=lpView]').forEach((el) => (el.hidden = !lpOn));
    const tw = v.body.querySelector<HTMLElement>('.cn-tablewrap');
    if (tw) {
      let list = scored;
      for (const x of list) huntAlert(x.r, x.s, huntOf(x.r, x.s));
      if (cfg.safeOnly) list = list.filter((x) => x.s.safety.verdict === 'safe');
      if (cfg.huntOnly) list = list.filter((x) => { const tr = huntOf(x.r, x.s).tier; return tr === '3x-watch' || tr === 'building'; });
      if (lpOn && cfg.lpView !== 'all') list = list.filter((x) => (cfg.lpView === 'migrated' ? !!x.r.pair.curve?.complete : !!x.r.pair.curve && !x.r.pair.curve.complete));
      const f = SORTS[cfg.sortK] ?? SORTS.vol;
      list = [...list].sort((a, b) => {
        const x = f(a.s);
        const y = f(b.s);
        return (typeof x === 'string' ? x.localeCompare(y as string) : (x as number) - (y as number)) * cfg.sortDir;
      });
      const t = now();
      v.mem.prune(new Set(order));
      const moving = list.map((x) => ({
        ...x,
        m: v.mem.note(x.r.key, { price: x.r.pair.priceUsd, verdict: x.r.scanning && !x.r.scan ? 'scanning' : x.s.safety.verdict, scores: { safety: x.s.safety.score, mom: x.s.momentum.score, hold: x.s.hold.score, social: x.s.social.score } }, t),
      }));
      // Count-ups only for a handful of changes at once (a fresh 100-row load just grows its bars).
      const nCount = moving.reduce((n, x) => n + (['safety', 'mom', 'hold', 'social'] as const).filter((k) => x.m.scoreAge[k] < MS.count && x.m.from[k] !== Math.round(k === 'safety' ? x.s.safety.score : k === 'mom' ? x.s.momentum.score : k === 'hold' ? x.s.hold.score : x.s.social.score)).length, 0);
      const cuOn = !reduced() && nCount <= 48;
      countUps = cuOn && nCount > 0;
      const rm = reduced();
      const th = (k: string, t: string, title = '') => `<th data-sort="${k}" class="${cfg.sortK === k ? (cfg.sortDir > 0 ? 'asc' : 'desc') : ''}"${title ? ` title="${esc(title)}"` : ''}>${t}</th>`;
      const html = list.length
        ? `<table class="cn-t"><thead><tr><th></th>${th('sym', 'Token')}${th('age', 'Age', 'Pair age')}${th('price', 'Price', 'Price in USD (DexScreener); flashes green / red when it moves')}${th('m5', '5m', 'Price change, 5 minutes')}${th('h1', '1h', 'Price change, 1 hour')}${th('h6', '6h', 'Price change, 6 hours')}${th('h24', '24h', 'Price change, 24 hours')}${th('move', 'Move', '🚀 pumping · 🔥 about to pump · 📉 dumping · ⚠ about to fall. From volume pace and buy / sell mix. Signals, not promises.')}<th title="Price path rebuilt from the 5m / 1h / 6h / 24h changes">24h path</th>${th('liq', 'Liquidity', 'Pool liquidity in USD')}${th('vol', 'Vol 24h', '24h volume in USD')}${th('fdv', 'FDV', 'Fully diluted valuation (market cap when FDV is missing)')}${th('tx', 'Buys / sells', '24h transactions')}${th('hunt', '3X', '3X Hunter 0–100: pump-score setup + market cap / liquidity / buyer growth across rescans + source breadth + radar, minus "already ran". Rescan (or Auto) to build the growth reading. A ranking screen, not a forecast.')}${th('safety', 'Safety', 'Safety score with hard gates (honeypot, taxes, owner powers, LP, holders, code)')}${th('mom', 'Momentum', 'Short-term momentum score 0–100 (a screen, not a forecast)')}${th('hold', 'Hold', 'Longer-hold quality score 0–100 (a screen, not advice)')}${th('social', 'Social', 'Social presence score 0–100 from listed links')}<th>Screen</th></tr></thead><tbody>${moving
            .map(({ r, s, m }, i) => {
              const p = r.pair;
              const b = p.buys.h24;
              const se = p.sells.h24;
              const delay = Math.min(i, 24) * MS.stagger;
              const entering = !rm && m.newAge < delay + MS.enter;
              const flash = !rm && m.priceAge < MS.flash;
              const drawing = !rm && m.newAge < delay + MS.draw;
              return `<tr data-key="${esc(r.key)}" class="${v.sel === r.key ? 'sel' : ''}${entering ? ' cn-in' : ''}"${entering ? ` style="animation-delay:${Math.round(delay - m.newAge)}ms"` : ''}><td><button class="cn-star${inWatch(p.chainId, p.address) ? ' on' : ''}" data-watch="${esc(r.key)}" title="Watchlist">${inWatch(p.chainId, p.address) ? '★' : '☆'}</button></td><td class="cn-tok">${icon(p)}<span><b>${esc(p.symbol)}</b> <small>${esc(p.name.slice(0, 22))}</small><br><span class="cn-chain">${esc(chainOf(p.chainId).label)}</span> <small class="cn-mut">${esc(dexLabel(p))}${p.boosts ? ` · ⚡${p.boosts}` : ''}</small>${lpTags(p)}</span></td><td>${age(p)}</td><td class="cn-px${flash ? ` cn-fl ${m.priceDir > 0 ? 'cn-fl-up' : 'cn-fl-dn'}` : ''}"${flash ? ` style="--fd:${-Math.round(m.priceAge)}ms"` : ''}>${price(p.priceUsd)}</td><td>${pct(p.chg.m5)}</td><td>${pct(p.chg.h1)}</td><td>${pct(p.chg.h6)}</td><td>${pct(p.chg.h24)}</td>${moveCell(p)}<td>${spark(p, drawing ? delay + 120 - m.newAge : undefined)}</td><td>${usd(p.liquidityUsd)}</td><td>${usd(p.vol.h24)}</td><td>${usd(p.fdv || p.mcap)}</td><td><span class="cn-up">${b.toLocaleString()}</span> / <span class="cn-dn">${se.toLocaleString()}</span>${imbBar(b, se)}</td><td>${huntCell(huntOf(r, s))}</td><td>${badge(r, s, m, cuOn)}</td><td>${bar(s.momentum.score, 'Momentum score', m.from.mom, m.scoreAge.mom, cuOn)}</td><td>${bar(s.hold.score, 'Hold score', m.from.hold, m.scoreAge.hold, cuOn)}</td><td>${bar(s.social.score, 'Social score', m.from.social, m.scoreAge.social, cuOn)}</td><td><span class="cn-lbl">${screenLabel(s, lists)}</span></td></tr>`;
            })
            .join('')}</tbody></table>`
        : loading
          ? SKELETON
          : emptyState(cfg.safeOnly && scored.length ? 'No token passed the safety gates yet (scans still running?). Untick “Safe only” to see all.' : order.length ? 'Nothing to show.' : 'Press <b>Scan</b> to load tokens.');
      if (html !== v.tableHtml) {
        const scrollTop = tw.scrollTop;
        tw.innerHTML = html;
        v.tableHtml = html;
        syncLoops(tw);
        tw.scrollTop = scrollTop;
      }
      // Animations still running: repaint once they end so their markup (delays) is dropped.
      if (!rm && moving.some((x) => x.m.newAge < 24 * MS.stagger + MS.draw || x.m.priceAge < MS.flash || x.m.verdictAge < MS.pop || Math.min(x.m.scoreAge.mom, x.m.scoreAge.hold, x.m.scoreAge.social, x.m.scoreAge.safety) < MS.bar)) settleLater();
    }
  } else {
    const r = v.sel ? rows.get(v.sel) : undefined;
    const sc = r ? !!r.scanning : false;
    setStatus(v, `${esc(v.checkMsg ?? 'Paste a contract / mint address: every security provider covering its chain runs, plus the source-code scan.')} ${sourceDots()}`, r && (sc || r.scan) ? { done: r.scan ? 1 : 0, total: 1, busy: sc, title: sc ? 'Deep scan running' : 'Deep scan done' } : undefined);
    paintCheckHead(v, r);
  }
  paintDrawer(v);
  if (countUps || v.body.querySelector('[data-cu]')) startTicker();
}

let settleT = 0;
/** One trailing repaint ~1 s after the last animated change, so finished animations leave clean markup. */
function settleLater() {
  if (settleT) return;
  settleT = window.setTimeout(() => {
    settleT = 0;
    schedule();
  }, 1000);
}

/** Token check header: the safety gauge (needle + arc + count-up), live provider ticks and the checklist. */
function paintCheckHead(v: View, r: Row | undefined) {
  const head = v.body.querySelector<HTMLElement>('.cn-ckhead');
  if (!head) return;
  if (!r) {
    head.hidden = true;
    return;
  }
  head.hidden = false;
  const c = chainOf(r.pair.chainId);
  if (v.ckKey !== r.key) {
    v.ckKey = r.key;
    v.ckSig = undefined;
    v.checks = new Map();
    v.provs = new Map();
    v.gaugeScore = undefined;
  }
  // Gauge
  const s = scoredOf(r);
  const known = !!r.scan && s.safety.verdict !== 'unknown';
  const g = gaugeGeometry(known ? s.safety.score : undefined);
  const gauge = head.querySelector<HTMLElement>('.cn-gauge');
  if (gauge) {
    gauge.classList.toggle('wait', !!r.scanning && !r.scan);
    gauge.dataset.v = known ? s.safety.verdict : 'unknown';
    const arc = gauge.querySelector<SVGElement>('.cn-garc');
    if (arc) arc.style.strokeDashoffset = String(g.offset);
    const ndl = gauge.querySelector<SVGElement>('.cn-gndl');
    if (ndl) ndl.style.transform = `rotate(${g.angle}deg)`;
    const num = gauge.querySelector<HTMLElement>('.cn-gval b');
    const sig = `${r.key}|${known ? s.safety.score : '-'}`;
    if (num && v.gaugeKey !== sig) {
      v.gaugeKey = sig;
      if (known) {
        const from = v.gaugeScore ?? 0;
        num.textContent = String(s.safety.score);
        if (!reduced() && from !== s.safety.score) Object.assign(num.dataset, { cu: String(from), cuTo: String(s.safety.score), cuAt: now().toFixed(0) });
        v.gaugeScore = s.safety.score;
      } else num.textContent = '—';
    }
    const vd = gauge.querySelector<HTMLElement>('.cn-gverd');
    if (vd) {
      const [t, cls] = r.scanning && !r.scan ? ['Scanning…', 'cn-unknown'] : VERDICT[s.safety.verdict];
      const want = `cn-gverd cn-badge ${cls}`;
      if (vd.className !== want || vd.textContent !== t) {
        vd.className = want;
        vd.textContent = t;
      }
    }
  }
  // Providers: tick off live as each host answers during the scan (hostStatus), final from the scan result.
  const provs = expectedProviders(c, r.pair.address);
  const pstate = (name: string, host: string): string => {
    if (r.scan) return r.scan.answered.includes(name) ? 'ok' : r.scan.errors[name] ? 'bad' : 'na';
    const h = hostStatus.get(host);
    if (r.scanning && h && h.at >= (r.scanStart ?? Infinity)) return h.ok ? 'ok' : 'bad';
    return r.scanning ? 'wait' : 'na';
  };
  const pv = provs.map((x) => ({ ...x, st: pstate(x.name, x.host) }));
  const checks = securityChecklist({ chain: { ...c, solana: c.id === 'solana' }, sec: r.scan?.security, code: r.scan?.code, verified: r.scan?.verified, answered: r.scan?.answered.length, covered: r.scan?.covered.length });
  const sig = pv.map((x) => x.st).join(',') + '|' + checks.map((x) => `${x.id}:${x.state}:${x.note}`).join(',');
  if (sig !== v.ckSig) {
    v.ckSig = sig;
    const prevP = v.provs ?? new Map<string, string>();
    const pbox = head.querySelector<HTMLElement>('.cn-ckprov');
    const PLBL: Record<string, string> = { ok: 'answered', bad: 'failed', wait: 'waiting', na: 'no data' };
    if (pbox)
      pbox.innerHTML = pv.length
        ? `<small class="cn-mut">Providers</small>${pv.map((x) => `<span class="cn-pv ${x.st}${prevP.get(x.name) !== x.st && x.st !== 'wait' ? ' cn-tick' : ''}" title="${esc(`${x.name}: ${PLBL[x.st]}${r.scan?.errors[x.name] ? ` (${r.scan.errors[x.name]})` : ''}`)}"><i></i>${esc(x.name)}</span>`).join('')}`
        : '<small class="cn-mut">No keyless security provider covers this chain: treat it as unverified.</small>';
    v.provs = new Map(pv.map((x) => [x.name, x.st]));
    const changed = changedChecks(v.checks ?? new Map(), checks);
    const ul = head.querySelector<HTMLElement>('.cn-cklist');
    const ICON: Record<CheckState, string> = {
      pending: '<i class="cn-ckdot"></i>',
      pass: '<svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7"/></svg>',
      warn: '<b>!</b>',
      fail: '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
      na: '<b>–</b>',
    };
    const TIP: Record<CheckState, string> = { pending: 'Waiting for the deep scan', pass: 'Passed', warn: 'Caution', fail: 'Failed', na: 'Not reported by the providers for this chain' };
    if (ul)
      ul.innerHTML = checks
        .map((x) => {
          const ci = changed.indexOf(x.id);
          return `<li class="cn-ck s-${x.state}${ci >= 0 && !reduced() ? ' cn-tick' : ''}"${ci >= 0 ? ` style="--ci:${ci}"` : ''} title="${esc(`${TIP[x.state]}${x.note ? ` · ${x.note}` : ''}`)}"><span class="cn-cki">${ICON[x.state]}</span><span>${esc(x.label)}</span><small class="cn-mut">${esc(x.note)}</small></li>`;
        })
        .join('');
    v.checks = new Map(checks.map((x) => [x.id, x.state]));
  }
  // Live provider ticks need polling while the scan runs (hostStatus changes do not schedule a repaint).
  if (r.scanning && !v.liveTimer)
    v.liveTimer = window.setTimeout(() => {
      v.liveTimer = 0;
      schedule();
    }, 250);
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
/** Discovery-only hosts (Settings table; the scanner shows them on its Feeds line). */
const DISC_HOSTS: Array<[string, string]> = [
  ['lite-api.jup.ag', 'Jupiter'],
  ['api.coingecko.com', 'CoinGecko'],
  ['api-sdk.zora.engineering', 'Zora'],
  ['www.clanker.world', 'Clanker (via app proxy)'],
];
function sourceDots(): string {
  return `<span class="cn-dots">${HOSTS.map(([h, n]) => {
    const s = hostStatus.get(h);
    return s ? `<span class="cn-dot ${s.ok ? 'ok' : 'bad'}" title="${esc(n)}: ${s.ok ? `OK ${s.ms} ms` : esc(s.error ?? 'error')}">${esc(n)}</span>` : '';
  }).join('')}</span>`;
}

// ── Detail drawer ──────────────────────────────────────────────────────────

/** Drawer buttons that hand the token to the other Coin modules (see coinAction). */
const XACTS: Array<[string, string, string, string]> = [
  ['pump', '📈', 'Pump analysis', 'Pump analysis: 3X+ potential heuristic, base rate of similar setups and an exit plan (estimates, not advice)'],
  ['chart', '📊', 'Chart', 'Candlestick chart: EMA / VWAP / RSI, live swaps, your entry and the exit plan; open it on the main chart'],
  ['trade', '💱', 'Trade', 'Open the Trade window on this token. Real trades always need your wallet’s approval.'],
  ['paper', '📒', 'Paper buy', 'Practise a buy in the paper wallet (virtual money, no real funds)'],
  ['selltest', '🧪', 'Sell test', 'Can this token be bought AND sold? Simulated swap, taxes, pause / blacklist / freeze checks'],
  ['whales', '🐋', 'Track whales', 'Open the Whale tracker to follow the big holders of this token'],
  ['launch', '🎯', 'Launch check', 'Launch forensics: snipers, same-block bundles, dev holdings and sells, insider networks, launch fairness'],
  ['explorer', '🔎', 'Explorer scan', 'Explorer scan: verified source, proxy, owner, deployer, holders and bytecode'],
  ['autopsy', '🔬', 'Scam autopsy', 'Scam autopsy: how this token could trap buyers — honeypot mechanism, owner powers, trapped value, deployer, money trail (read-only)'],
  ['radar', '🚨', 'Pump radar', 'Pump radar: this token\u2019s pump phase and P(≥2×) / P(≥3×) prediction with its top drivers (probabilities, not promises)'],
];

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
  // Motion: slide in when the drawer opens, stagger the sections for a new token, fade the body on a tab switch.
  const fresh = dr.hidden;
  const prevK = dr.dataset.k ?? '';
  const t = now();
  if (fresh || !prevK.startsWith(`${r.key}|`)) v.dAt = t;
  else if (prevK !== `${r.key}|${v.tab}`) v.tabAt = t;
  dr.hidden = false;
  if (fresh && !reduced()) {
    dr.classList.remove('cn-slide');
    void dr.offsetWidth; // restart the slide-in (once per open, not per repaint)
    dr.classList.add('cn-slide');
  }
  const dAge = t - (v.dAt ?? -1e9);
  const tAge = t - (v.tabAt ?? -1e9);
  dr.classList.toggle('cn-stag', !reduced() && dAge < MS.drawer);
  dr.classList.toggle('cn-tabfx', !reduced() && tAge < MS.tab && dAge >= MS.drawer);
  dr.style.setProperty('--d', `${-Math.round(Math.min(dAge, MS.drawer))}ms`);
  dr.style.setProperty('--t', `${-Math.round(Math.min(tAge, MS.tab))}ms`);
  const s = scoredOf(r);
  const p = r.pair;
  const scrollEl = dr.querySelector<HTMLElement>('.cn-dbody');
  const keepScroll = scrollEl && dr.dataset.k === `${r.key}|${v.tab}` ? scrollEl.scrollTop : 0;
  dr.dataset.k = `${r.key}|${v.tab}`;
  const [vt, vc] = VERDICT[s.safety.verdict];
  dr.innerHTML = `<div class="cn-dhead">${icon(p, 34)}<div class="cn-dtitle"><b>${esc(p.name)}</b> <span class="cn-mut">${esc(p.symbol)} / ${esc(p.quoteSymbol)}</span><br><span class="cn-chain">${esc(chainOf(p.chainId).label)}</span> <span class="cn-mut">${esc(dexLabel(p))} · ${age(p)} old · </span><code class="cn-addr" title="${esc(p.address)}">${esc(short(p.address))}</code> <button class="cn-mini" data-copy="${esc(p.address)}" title="Copy address">⧉ Copy</button></div>
<div class="cn-dprice">${price(p.priceUsd)}<br>${pct(p.chg.h24)} <small class="cn-mut">24h</small></div>
<span class="cn-badge cn-big ${vc}">${r.scanning ? '<i class="cn-spin"></i>' : ''}${vt}${s.safety.verdict !== 'unknown' ? ` ${s.safety.score}` : ''}</span>
<div class="cn-dacts"><button class="cn-mini${inWatch(p.chainId, p.address) ? ' on' : ''}" data-watch="${esc(r.key)}">${inWatch(p.chainId, p.address) ? '★ Watching' : '☆ Watch'}</button><button class="cn-mini" data-act="rescan" title="Run every provider again">↻ Rescan</button>${v.kind === 'scanner' ? '<button class="cn-mini" data-act="close" title="Close">✕</button>' : ''}</div></div>
<div class="cn-xacts">${XACTS.map(([k, ic, t, tip]) => `<button class="cn-xa" data-xact="${k}" title="${esc(tip)}"><span aria-hidden="true">${ic}</span>${t}</button>`).join('')}</div>
<div class="cn-links">${link(dextoolsUrl(p.chainId, p.pairAddress), 'DEXTools ↗')}${link(dexscreenerUrl(p.chainId, p.pairAddress), 'DexScreener ↗')}${link(geckoterminalUrl(p.chainId, p.pairAddress), 'GeckoTerminal ↗')}${link(birdeyeUrl(p.chainId, p.address), 'Birdeye ↗')}${link(dexguruUrl(p.chainId, p.address), 'DexGuru ↗')}${link(poocoinUrl(p.chainId, p.address), 'PooCoin ↗')}${link(explorerUrl(p.chainId, p.address), 'Explorer ↗')}${p.chainId === 'solana' ? link(`https://rugcheck.xyz/tokens/${encodeURIComponent(p.address)}`, 'RugCheck ↗') : ''}${chainOf(p.chainId).honeypotIs ? link(`https://honeypot.is/?address=${encodeURIComponent(p.address)}`, 'honeypot.is ↗') : ''}${chainOf(p.chainId).goplus ? link(`https://gopluslabs.io/token-security/${chainOf(p.chainId).goplus}/${encodeURIComponent(p.address)}`, 'GoPlus ↗') : ''}<span class="cn-perp" title="Checking for a long / short (perp) market…">📉 Perp…</span></div>
${sourcesLine(r)}
${lpBox(p)}
<div class="cn-dtabs">${DTABS.map(([k, t]) => `<button data-dtab="${k}" class="${v.tab === k ? 'on' : ''}">${t}</button>`).join('')}</div>
<div class="cn-dbody">${tabHtml(v, r, s)}</div>`;
  syncLoops(dr);
  fillPerp(dr, p);
  const nb = dr.querySelector<HTMLElement>('.cn-dbody');
  if (nb) nb.scrollTop = keepScroll;
  if (dr.querySelector('[data-cu]')) startTicker();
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
  const ok = r.pair.source === 'launchpad' ? [...(r.pair.origins ?? ['launchpad feed'])] : [r.pair.source === 'geckoterminal' ? 'GeckoTerminal' : 'DexScreener', ...(r.pair.origins ?? [])];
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
      const mAge = now() - (v.dAt ?? -1e9);
      const meter = (k: string, val: number, tip: string) => `<div class="cn-stat cn-dm"><small>${k}</small>${bar(val, tip, 0, mAge, true)}</div>`;
      const meters = `<div class="cn-dmeters">${meter('Safety', s.safety.verdict === 'unknown' ? 0 : s.safety.score, 'Safety score 0–100 (hard gates: honeypot, taxes, owner powers, LP, holders, code)')}${meter('Momentum', s.momentum.score, 'Short-term momentum 0–100 (a screen, not a forecast)')}${meter('Hold', s.hold.score, 'Longer-hold quality 0–100 (a screen, not advice)')}${meter('Social', s.social.score, 'Social presence 0–100 from listed links')}</div>`;
      return `${meters}${g.length ? `<div class="cn-gates"><b>✖ Failed hard gates (excluded from the safe lists):</b><ul>${g.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : r.scan ? '<div class="cn-pass">✔ No hard gate failed.</div>' : r.scanning ? '<div class="cn-mut cn-pad"><i class="cn-spin"></i> Deep scan running…</div>' : ''}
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

/** A placeholder pair for an address DexScreener does not list (the security scan still runs on it). */
const stubPair = (chainId: string, address: string): TokenPair => ({ chainId, dexId: '', pairAddress: address, address, name: short(address), symbol: '?', quoteSymbol: '', priceUsd: 0, liquidityUsd: 0, fdv: 0, mcap: 0, vol: { m5: 0, h1: 0, h6: 0, h24: 0 }, chg: { m5: 0, h1: 0, h6: 0, h24: 0 }, buys: { m5: 0, h1: 0, h6: 0, h24: 0 }, sells: { m5: 0, h1: 0, h6: 0, h24: 0 }, createdAt: 0, websites: [], socials: [], boosts: 0, source: 'dexscreener' });

const openMini = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
const fire = (name: string, detail: unknown) => document.dispatchEvent(new CustomEvent(name, { detail }));

/** Token picked by 'trademax:coin-open' before a scanner window existed; the next scanner window selects it. */
let pendingSel: string | undefined;
/** Drawer tab asked for with that pending token. */
let pendingTab: string | undefined;
/** 'trademax:coin-open' {chainId, address}: opens the scanner window with that token in the drawer. */
async function openToken(chainId: string, address: string, tab = 'overview'): Promise<void> {
  if (!DTABS.some(([k]) => k === tab)) tab = 'overview';
  if (!chainId || !address) return;
  openMini('coin-scanner');
  const key = scanKey(chainId, address);
  let r = rows.get(key);
  if (!r) {
    let p: TokenPair | undefined;
    try {
      p = bestPairs(await dexTokens([{ chainId, address }]))
        .filter((x) => x.chainId === chainId && x.address.toLowerCase() === address.toLowerCase())
        .sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
    } catch {
      /* not listed / offline: scan the bare address */
    }
    r = upsert(p ?? stubPair(chainId, address));
  }
  const v = [...views].find((x) => x.kind === 'scanner' && x.body.isConnected);
  if (v) {
    v.tab = tab;
    select(v, r.key);
  } else {
    pendingSel = r.key;
    pendingTab = tab;
  }
}

/** Drawer action buttons: hand the token to the module that owns that feature. */
function coinAction(kind: string, p: TokenPair): void {
  const d = { chainId: p.chainId, address: p.address };
  if (kind === 'pump') return void fire('trademax:coin-analyze', { ...d, pairAddress: p.pairAddress, mode: 'pump' });
  if (kind === 'trade') return void fire('trademax:coin-trade', d);
  if (kind === 'chart') {
    openMini('coin-chart');
    return void fire('trademax:coin-chart', { ...d, pairAddress: p.pairAddress });
  }
  if (kind === 'explorer') {
    openMini('coin-explorer');
    return void fire('trademax:explorer-prefill', { mode: 'scan', input: p.address, chainId: p.chainId });
  }
  if (kind === 'autopsy') {
    openMini('coin-autopsy');
    return void fire('trademax:coin-autopsy', d);
  }
  if (kind === 'radar') {
    openMini('coin-radar');
    return void fire('trademax:coin-radar-predict', { ...d, symbol: p.symbol });
  }
  if (kind === 'launch') {
    openMini('coin-launch');
    return void fire('trademax:coin-launch', { ...d, pairAddress: p.pairAddress });
  }
  // Paper wallet, Sell test and Whale tracker have no token hand-off event yet: open their window and announce it.
  const m: Record<string, [string, string]> = { paper: ['paper-buy', 'coin-paper'], selltest: ['sell-test', 'coin-selltest'], whales: ['track-whales', 'coin-whales'] };
  const x = m[kind];
  if (!x) return;
  openMini(x[1]);
  fire('trademax:coin-action', { action: x[0], ...d });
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
      p = stubPair(c, q);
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
    const btn = t.closest<HTMLElement>('[data-mode],[data-act],[data-sort],[data-watch],[data-copy],[data-dtab],[data-tf],[data-pick],[data-goto],[data-xact],tr[data-key]');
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
    else if (d.act === 'sources') openMini('coin-settings');
    else if (d.act === 'check') {
      const q = body.querySelector<HTMLInputElement>('[data-k=checkQ]')?.value ?? '';
      const c = body.querySelector<HTMLSelectElement>('[data-k=checkChain]')?.value ?? '';
      void runCheck(v, q, c);
    } else if (d.xact) {
      const r = v.sel ? rows.get(v.sel) : undefined;
      if (r) {
        coinAction(d.xact, r.pair);
        if (!reduced()) {
          btn.classList.remove('cn-fired');
          void btn.offsetWidth;
          btn.classList.add('cn-fired');
        }
      }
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
    else if (k === 'huntOnly') cfg.huntOnly = t.checked;
    else if (k === 'huntAlert') cfg.huntAlert = t.checked;
    else if (k === 'lpView') cfg.lpView = (['all', 'curve', 'migrated'].includes(t.value) ? t.value : 'all') as LpView;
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
  const v: View = { body, kind: 'scanner', tab: 'overview', tf: '1h', mem: new MotionMemory() };
  views.add(v);
  scannerShell(v);
  enlarge(body, 1320, 820);
  const off = wire(v);
  if (pendingSel && rows.has(pendingSel)) {
    v.tab = pendingTab ?? 'overview';
    select(v, pendingSel);
  }
  pendingSel = undefined;
  pendingTab = undefined;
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
  const v: View = { body, kind: 'check', tab: 'overview', tf: '1h', mem: new MotionMemory() };
  views.add(v);
  checkShell(v);
  enlarge(body, 980, 800);
  const off = wire(v);
  void loadDextoolsKey();
  schedule();
  setTimeout(() => body.querySelector<HTMLInputElement>('[data-k=checkQ]')?.focus(), 50);
  return () => {
    off();
    clearTimeout(v.liveTimer);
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
<h4>Discovery sources</h4>
<p class="cn-mut">Where the scanner finds tokens. Each mode (Trending, New pairs, 🎉 Launchpads) uses the sources ticked here; the scanner's “Feeds” line shows each one live / failed.</p>
<table class="cn-sec">${SOURCE_DEFS.map((d) => `<tr><td><label class="cn-chk"><input type="checkbox" data-src="${d.id}"${sourceOn(d.id, cfg.src) ? ' checked' : ''}>${esc(d.label)}</label></td><td class="cn-mut">${esc(d.desc)}</td><td class="cn-mut">${d.modes.map((m) => MODES.find(([k]) => k === m)?.[1] ?? m).join(', ')}</td></tr>`).join('')}</table>
<div class="cn-row" style="flex-wrap:wrap;gap:8px" title="Up to ${CR_MAX_LISTS} lists (keyless burst limit: 5 calls/min). All-time highs and Most favorited have no public API."><b>Coinranking lists</b>${CR_LISTS.map((l) => `<label class="cn-chk"><input type="checkbox" data-crl="${l.id}"${crListsOf(cfg.crLists).includes(l.id) ? ' checked' : ''}>${esc(l.label)}</label>`).join('')}<small class="cn-mut">each refreshed every ${Math.round(crTtlMs(crListsOf(cfg.crLists).length) / 60_000)} min (free tier: 2,500 calls/month)</small></div>
<h4>Sources (live status)</h4>
<table class="cn-sec">${[...HOSTS, ...DISC_HOSTS].map(([h, n]) => {
      const s = hostStatus.get(h);
      return `<tr><td>${esc(n)}</td><td>${s ? (s.ok ? `<span class="cn-up">✔ OK</span> ${s.ms} ms` : `<span class="cn-dn">✖ ${esc(s.error ?? 'error')}</span>`) : '<span class="cn-mut">not called yet</span>'}</td><td class="cn-mut">${esc(h)}</td></tr>`;
    }).join('')}</table>
<p class="cn-mut">With a key: DEXTools (audit), Birdeye (security / overview), Bitquery (GraphQL trader counts). Keyless: DexScreener (pairs, profiles, boosts, community takeovers), GeckoTerminal (trending / new pools, four.meme pools, OHLCV), Jupiter (Solana token lists with launchpad + organic score), CoinGecko (trending + meme markets), Zora and Clanker (Base launchpads), GoPlus Security (EVM, Solana, Tron), honeypot.is (buy / sell simulation on Ethereum, BSC, Base), RugCheck (Solana), Sourcify (verified source). All are called directly from the app.</p>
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
    if (t.dataset.crl) {
      const cur = crListsOf(cfg.crLists).filter((x) => x !== t.dataset.crl);
      if (t.checked) cur.push(t.dataset.crl as never);
      if (cur.length > CR_MAX_LISTS || !cur.length) {
        t.checked = !t.checked; // at least one, at most CR_MAX_LISTS
        return;
      }
      cfg.crLists = cur;
      saveCfg();
      return void render();
    }
    if (t.dataset.src) {
      cfg.src[t.dataset.src as SourceId] = t.checked;
      saveCfg();
      return;
    }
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
.cn-lp{margin-left:5px;font-size:10px;padding:0 5px;border-radius:6px;background:rgba(171,71,188,.18);color:#e1bee7}.cn-lp.mig{background:rgba(38,166,154,.16);color:#80cbc4}
.cn-srct{margin-left:5px;font-size:10px;opacity:.6}
.cn-lpbox{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;margin:2px 8px 4px;padding:5px 8px;border-radius:8px;background:rgba(171,71,188,.07);border:1px solid rgba(171,71,188,.2);font-size:11px}
.cn-lpbox>small{flex-basis:100%}
.cn-curve{display:inline-block;vertical-align:middle;width:80px;height:6px;border-radius:3px;background:rgba(255,255,255,.1);overflow:hidden}.cn-curve>i{display:block;height:100%;background:linear-gradient(90deg,#ab47bc,#26a69a)}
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
.cn-hunt{display:inline-flex;flex-direction:column;align-items:center;min-width:44px;padding:1px 5px;border-radius:5px;line-height:1.15;background:rgba(127,127,127,.12)}
.cn-hunt b{font-size:12px}.cn-hunt small{font-size:9.5px;opacity:.85;white-space:nowrap}
.cn-hunt-3x-watch{background:rgba(38,166,154,.22);color:#26a69a;box-shadow:inset 0 0 0 1px rgba(38,166,154,.55)}
.cn-hunt-building{background:rgba(255,179,0,.16);color:#ffb300}
.cn-hunt-blocked{background:rgba(239,83,80,.14);color:#ef5350}
.cn-empty,.cn-pad{padding:8px}
.cn-li{position:relative;will-change:auto}
.cn-drawer{width:min(560px,48%);flex:none;overflow:hidden;display:flex;flex-direction:column;border-radius:10px;border:1px solid rgba(255,255,255,.1);background:linear-gradient(160deg,rgba(30,36,44,.92),rgba(18,22,28,.92));backdrop-filter:blur(14px);box-shadow:0 8px 30px rgba(0,0,0,.35)}
.cn-drawer.cn-full{width:100%}
.cn-dhead{display:flex;gap:8px;align-items:center;padding:8px;border-bottom:1px solid rgba(255,255,255,.07);flex-wrap:wrap}
.cn-dtitle{flex:1;min-width:180px}.cn-dprice{text-align:right;font-size:14px;font-weight:600}
.cn-dacts{display:flex;gap:4px}
.cn-addr{font-size:11px;opacity:.8}
.cn-srcline{display:flex;gap:4px;flex-wrap:wrap;align-items:center;padding:2px 8px 4px}
.cn-links{display:flex;gap:8px;flex-wrap:wrap;padding:4px 8px}
.cn-mv{white-space:nowrap;font-weight:600;cursor:help}.cn-mv-pumping{color:#26a69a}.cn-mv-preparing{color:#9ccc65}.cn-mv-dumping{color:#ef5350}.cn-mv-weakening{color:#ffa726}
.cn-perp{font-size:11px;opacity:.85}.cn-perp-eligible a{color:#26a69a;font-weight:600}.cn-perp-suspended a{color:#ffa726}.cn-perp-unsupported,.cn-perp-other,.cn-perp-none{opacity:.6}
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
/* ── Motion (transform / opacity; off under prefers-reduced-motion) ── */
.cn-results{display:flex;flex-direction:column;gap:6px;flex:1;min-height:0;position:relative}
.cn-prog{position:absolute;left:0;right:0;top:-4px;height:2px;border-radius:2px;overflow:hidden;opacity:0;transition:opacity .3s;pointer-events:none;z-index:2}
.cn-prog.on{opacity:1}.cn-prog i{position:absolute;inset:0;width:35%;background:linear-gradient(90deg,transparent,#26a69a,#80cbc4,transparent);animation:cnIndet 1.25s cubic-bezier(.4,0,.2,1) infinite;will-change:transform}
@keyframes cnIndet{from{transform:translateX(-100%)}to{transform:translateX(290%)}}
.cn-stxt{display:inline-flex;flex-wrap:wrap;gap:6px;align-items:center}
.cn-radar{position:relative;width:18px;height:18px;flex:none;display:none}
.cn-radar.show{display:inline-block}
.cn-radar svg{width:18px;height:18px;transform:rotate(-90deg);display:block}
.cn-rtrk{fill:none;stroke:rgba(255,255,255,.12);stroke-width:2.4}
.cn-rfill{fill:none;stroke:#26a69a;stroke-width:2.4;stroke-linecap:round;transition:stroke-dashoffset .6s cubic-bezier(.2,.8,.2,1)}
.cn-radar i{position:absolute;inset:4px;border-radius:50%;background:conic-gradient(from 0deg,rgba(38,166,154,0) 0deg,rgba(38,166,154,0) 250deg,rgba(128,203,196,.85) 360deg);opacity:0;transition:opacity .3s}
.cn-radar.on i{opacity:1;animation:cnspin 1.1s linear infinite}
.cn-skel{padding:6px 4px;position:relative;overflow:hidden}
.cn-skr{display:flex;gap:14px;align-items:center;padding:7px 6px;border-bottom:1px solid rgba(255,255,255,.04)}
.cn-skr i{display:block;height:9px;border-radius:5px;background:rgba(255,255,255,.07)}.cn-skr i:first-child{height:18px}
.cn-skel::after{content:'';position:absolute;inset:0;background:linear-gradient(100deg,transparent 20%,rgba(255,255,255,.07) 45%,rgba(255,255,255,.12) 50%,rgba(255,255,255,.07) 55%,transparent 80%);transform:translateX(-100%);animation:cnShimmer 1.4s ease-in-out infinite;will-change:transform}
@keyframes cnShimmer{to{transform:translateX(100%)}}
.cn-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:140px;text-align:center;opacity:.85;animation:cnFadeUp .5s ease both}
.cn-float{font-size:30px;display:inline-block;animation:cnFloat 3.2s ease-in-out infinite;filter:drop-shadow(0 6px 10px rgba(0,0,0,.35))}
@keyframes cnFloat{50%{transform:translateY(-6px) rotate(-6deg)}}
@keyframes cnFadeUp{from{opacity:0;transform:translateY(6px)}}
.cn-t tbody tr.cn-in{animation:cnRowIn .42s cubic-bezier(.2,.8,.2,1) both}
@keyframes cnRowIn{from{opacity:0;transform:translateY(6px)}}
.cn-px{position:relative;font-variant-numeric:tabular-nums}
.cn-fl::after{content:'';position:absolute;inset:2px 0;border-radius:5px;pointer-events:none;opacity:0;animation:cnFlash .9s ease-out var(--fd,0ms) both}
.cn-fl-up::after{background:rgba(38,166,154,.32)}.cn-fl-dn::after{background:rgba(239,83,80,.32)}
@keyframes cnFlash{0%{opacity:1}100%{opacity:0}}
.cn-meter b{font-variant-numeric:tabular-nums;min-width:3ch}
.cn-meter i.cn-trk{width:40px;max-width:none;background:rgba(255,255,255,.07);overflow:hidden}
.cn-trk u{display:block;height:100%;border-radius:inherit;transform-origin:left center;transform:scaleX(var(--s,0))}
.cn-trk u.cn-grow{animation:cnGrow .65s cubic-bezier(.2,.8,.2,1) both}
@keyframes cnGrow{from{transform:scaleX(var(--f,0))}}
.cn-draw{stroke-dasharray:1;stroke-dashoffset:0;animation:cnDraw .7s ease-out both}
@keyframes cnDraw{from{stroke-dashoffset:1}}
.cn-badge{position:relative}
.cn-badge b{font-variant-numeric:tabular-nums}
.cn-danger::after,.cn-honeypot::after{content:'';position:absolute;inset:-1px;border-radius:inherit;border:1px solid currentColor;pointer-events:none;opacity:0;animation:cnPulse 1.8s cubic-bezier(.2,.7,.3,1) var(--php,0ms) infinite}
@keyframes cnPulse{0%{opacity:.75;transform:scale(1)}100%{opacity:0;transform:scale(1.35,1.6)}}
.cn-safe{box-shadow:0 0 8px rgba(38,166,154,.28)}
.cn-safe::after{content:'';position:absolute;inset:-3px;border-radius:inherit;pointer-events:none;box-shadow:0 0 12px 1px rgba(77,182,172,.45);opacity:.15;animation:cnGlow 3.2s ease-in-out var(--phg,0ms) infinite}
@keyframes cnGlow{50%{opacity:.7}}
.cn-pop{animation:cnPop .52s cubic-bezier(.2,1.4,.4,1) var(--pd,0ms) both}
@keyframes cnPop{0%{transform:scale(.7);opacity:.3}60%{transform:scale(1.12);opacity:1}100%{transform:scale(1)}}
.cn-shim{overflow:hidden}.cn-shim::before{content:'';position:absolute;inset:0;background:linear-gradient(100deg,transparent 30%,rgba(255,255,255,.14) 50%,transparent 70%);transform:translateX(-100%);animation:cnShimmer 1.3s ease-in-out infinite}
.cn-drawer.cn-slide{animation:cnSlide .42s cubic-bezier(.2,.8,.2,1) both}
@keyframes cnSlide{from{opacity:0;transform:translateX(28px)}}
.cn-drawer.cn-full.cn-slide{animation-name:cnFadeUp}
.cn-stag>*{animation:cnFadeUp .4s cubic-bezier(.2,.8,.2,1) both;animation-delay:calc(var(--d,0ms) + var(--i,0) * 55ms)}
.cn-stag>:nth-child(2){--i:1}.cn-stag>:nth-child(3){--i:2}.cn-stag>:nth-child(4){--i:3}.cn-stag>:nth-child(5){--i:4}.cn-stag>:nth-child(n+6){--i:5}
.cn-tabfx>.cn-dbody{animation:cnFadeUp .26s ease-out var(--t,0ms) both}
.cn-dmeters{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px;margin:0 0 7px}
.cn-dm .cn-meter{justify-content:flex-start;margin-top:3px}.cn-dm .cn-meter i.cn-trk{width:100%;flex:1;height:6px}
.cn-xacts{display:flex;gap:5px;flex-wrap:wrap;padding:6px 8px 2px}
.cn-xa{display:inline-flex;gap:5px;align-items:center;background:linear-gradient(180deg,rgba(255,255,255,.08),rgba(255,255,255,.03));border:1px solid rgba(255,255,255,.12);color:inherit;border-radius:8px;padding:3px 9px;cursor:pointer;font:inherit;font-size:11.5px;transition:transform .12s,border-color .15s,background .15s}
.cn-xa:hover{border-color:rgba(38,166,154,.5);background:rgba(38,166,154,.14);transform:translateY(-1px)}.cn-xa:active{transform:translateY(0) scale(.97)}
.cn-xa.cn-fired{animation:cnPop .45s cubic-bezier(.2,1.4,.4,1)}
.cn-ckhead{display:flex;gap:12px;align-items:stretch;padding:8px 10px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.05),rgba(255,255,255,.015));border:1px solid rgba(255,255,255,.08);animation:cnFadeUp .4s ease both}
.cn-gauge{position:relative;width:150px;flex:none;display:flex;flex-direction:column;align-items:center}
.cn-gauge svg{width:150px;height:90px;overflow:visible}
.cn-gtrk,.cn-garc{fill:none;stroke-width:9;stroke-linecap:round}
.cn-gtrk{stroke:rgba(255,255,255,.08)}
.cn-garc{stroke:url(#cnGg);stroke-dasharray:100;stroke-dashoffset:100;transition:stroke-dashoffset .95s cubic-bezier(.2,.8,.2,1)}
.cn-gndl{transform-box:view-box;transform-origin:60px 64px;transform:rotate(-90deg);transition:transform 1s cubic-bezier(.25,1.3,.4,1)}
.cn-gndl line{stroke:#e6e6e6;stroke-width:2.6;stroke-linecap:round}.cn-gndl circle{fill:#e6e6e6}
.cn-gauge.wait .cn-gndl{animation:cnSwing 1.6s ease-in-out infinite;transition:none}
@keyframes cnSwing{0%,100%{transform:rotate(-70deg)}50%{transform:rotate(70deg)}}
.cn-gval{position:absolute;top:48px;left:0;right:0;text-align:center;display:flex;flex-direction:column;line-height:1}
.cn-gval b{font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}.cn-gval small{font-size:10px;opacity:.6;margin-top:2px}
.cn-gverd{margin-top:8px}
.cn-gauge[data-v=honeypot] .cn-gndl line,.cn-gauge[data-v=danger] .cn-gndl line{stroke:#ef5350}.cn-gauge[data-v=safe] .cn-gndl line{stroke:#4db6ac}
.cn-ckcol{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
.cn-ckprov{display:flex;gap:5px;flex-wrap:wrap;align-items:center}
.cn-pv{display:inline-flex;gap:5px;align-items:center;font-size:10.5px;padding:1px 8px;border-radius:9px;background:rgba(255,255,255,.06)}
.cn-pv i{width:7px;height:7px;border-radius:50%;background:#777;display:inline-block}
.cn-pv.ok i{background:#26a69a;box-shadow:0 0 6px #26a69a}.cn-pv.bad i{background:#ef5350}.cn-pv.na i{background:#555}
.cn-pv.wait i{background:#ffb300;animation:cnBlink 1s ease-in-out infinite}
@keyframes cnBlink{50%{opacity:.25}}
.cn-pv.cn-tick{animation:cnPop .5s cubic-bezier(.2,1.4,.4,1) both}
.cn-cklist{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:3px 10px}
.cn-ck{display:flex;gap:7px;align-items:center;padding:2px 0;min-width:0}.cn-ck small{margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cn-cki{width:18px;height:18px;flex:none;border-radius:50%;display:inline-grid;place-items:center;background:rgba(255,255,255,.06);font-size:11px}
.cn-cki svg{width:12px;height:12px;fill:none;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;stroke:currentColor}
.cn-ck.s-pass .cn-cki{background:rgba(38,166,154,.2);color:#4db6ac}.cn-ck.s-fail .cn-cki{background:rgba(239,83,80,.2);color:#ef5350}
.cn-ck.s-warn .cn-cki{background:rgba(255,179,0,.18);color:#ffca28}.cn-ck.s-na{opacity:.55}
.cn-ckdot{width:6px;height:6px;border-radius:50%;background:#ffb300;display:block;animation:cnBlink 1s ease-in-out infinite}
.cn-ck.cn-tick .cn-cki{animation:cnPop .5s cubic-bezier(.2,1.4,.4,1) both;animation-delay:calc(var(--ci,0) * 110ms)}
.cn-ck.cn-tick svg path{stroke-dasharray:20;stroke-dashoffset:0;animation:cnTickDraw .4s ease-out both;animation-delay:calc(var(--ci,0) * 110ms + 120ms)}
@keyframes cnTickDraw{from{stroke-dashoffset:20}}
.cn-ck.cn-tick>span:nth-child(2),.cn-ck.cn-tick small{animation:cnFadeUp .35s ease both;animation-delay:calc(var(--ci,0) * 110ms)}
@media (prefers-reduced-motion:reduce){.cn-root *:not(.cn-spin),.cn-root *::before,.cn-root *::after,.cn-root{animation:none!important;transition:none!important}}
@media (max-width:700px){.cn-ckhead{flex-direction:column;align-items:center}.cn-dmeters{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:900px){.cn-lists{grid-template-columns:1fr}.cn-drawer:not(.cn-full){position:absolute;right:6px;top:6px;bottom:6px;width:calc(100% - 12px);z-index:5}.cn-main{position:relative}}
`;

// ── Ribbon: one curated Coin ribbon in a fixed order ──
// The satellite modules (Paper, Explorers, Analysis, Trade, Whales, Tools, Forensics, Journal, Auto, Global flow)
// still append their own ribbon groups and re-add them if removed, so those stay in the pane but hidden (and pinned
// out of ribbon-fit). Each curated button either runs this module's own action (data-coin) or presses the matching
// hidden module button (data-cnr = "Caption|Label|window key"), so every module keeps its own behaviour; the window
// key opens it directly if that module has not loaded yet. Duplicates are left out: the Auto-entry Settings (in its
// window), Journal Stats (a Journal tab), New pools (an LP monitor tab) and Smart money (a Whale tracker panel).
// `open` = a window key opened directly (windows with no satellite ribbon group of their own, e.g. Pipeline, Radar).
interface RItem { l: string; i: string; tip: string; coin?: string; via?: string; open?: string }
const RGROUPS: Array<{ id: string; cap: string; big: RItem[]; small: RItem[] }> = [
  { id: 'cnrFind', cap: 'Find', big: [{ l: 'Scanner', i: '🪙', coin: 'scanner', tip: 'DEX token scanner on every chain: search, safety, momentum and hold scores' }], small: [
    { l: 'Trending', i: '🔥', coin: 'trending', tip: 'Trending tokens (DexScreener boosts + GeckoTerminal trending pools)' },
    { l: 'New pairs', i: '✨', coin: 'new', tip: 'Newest token profiles and pools' },
    { l: 'Watchlist', i: '★', coin: 'watchlist', tip: 'Your starred tokens' },
  ] },
  { id: 'cnrSafety', cap: 'Safety', big: [{ l: 'Token check', i: '🛡', coin: 'check', tip: 'Deep anti-honeypot check: simulation, taxes, owner powers, LP, holders, verified code' }], small: [
    { l: 'Sell test', i: '🧪', via: 'Paper|Sell test|coin-selltest', tip: 'Can it be bought AND sold? Simulated round trip, no real funds' },
    { l: 'Explorer scan', i: '🔎', via: 'Explorers|Explorer scan', tip: 'What the block explorer says: verified source, proxy, owner, holders' },
    { l: 'Deployer check', i: '👤', via: 'Explorers|Deployer check', tip: 'Who deployed it and what else they launched' },
    { l: 'Launch check', i: '🎯', via: 'Tools|Launch check|coin-launch', tip: 'Snipers, bundled buys and dev holdings at launch' },
    { l: 'Scam autopsy', i: '🔬', via: 'Forensics|Scam autopsy|coin-autopsy', tip: 'How a token traps buyers, who deployed it, where the money went (read-only)' },
  ] },
  { id: 'cnrAnalysis', cap: 'Analysis', big: [{ l: 'Pump analysis', i: '📈', via: 'Analysis|Pump analysis|coin-pump', tip: '3X+ heuristic score, historical base rate and exit plan (estimates, not financial advice)' }], small: [
    { l: 'Chart', i: '📊', coin: 'chart', tip: 'Candlestick chart of a token: EMA 20 / 50, VWAP, RSI, live swaps, your entry and exit plan — and open it on the main chart' },
    { l: 'Exit planner', i: '🎯', via: 'Analysis|Exit planner|coin-exit', tip: 'Stop, take-profit ladder, trailing and time stop, size cap' },
    { l: 'LP monitor', i: '💧', via: 'Analysis|LP monitor|coin-lp', tip: 'Liquidity tracking, rug / LP-removal alerts, lock status, new pools' },
    { l: 'Market', i: '🌡', via: 'Tools|Market|coin-market', tip: 'Meme-market regime: majors trend, sector heat, gas' },
    { l: 'Compare', i: '⚖', via: 'Tools|Compare|coin-compare', tip: 'Compare 2–4 tokens side by side' },
    { l: 'Globe', i: '🌐', via: 'Global flow|Globe|coin-globe', tip: 'Live on-chain meme-coin swaps on a 3D globe (positions by chain, not geography)' },
    { l: 'Map', i: '🗺', via: 'Global flow|Map|coin-globe', tip: 'The same live swaps on a world map' },
    { l: 'Radar', i: '🚨', open: 'coin-radar', tip: 'Pump radar: early pumps from live swap flow, P(≥2×) / P(≥3×) predictions with top drivers, and out-of-sample model accuracy (probabilities, not promises)' },
  ] },
  { id: 'cnrTrade', cap: 'Trade & wallet', big: [
    { l: 'Wallet', i: '👛', via: 'Trade|Wallet|coin-wallet', tip: 'Connect MetaMask / Rabby / Coinbase Wallet / Phantom (your key never enters TradeMax)' },
    { l: 'Trade', i: '💱', via: 'Trade|Trade|coin-trade', tip: 'Real swaps signed in your wallet' },
    { l: 'Pipeline', i: '🧭', open: 'coin-pipeline', tip: 'Auto pipeline: find → safety → analysis (pump, phase & P(≥2×), entry timing) → trade → monitor. Dry run and paper by default' },
  ], small: [
    { l: 'Auto rules', i: '⚙', via: 'Trade|Auto rules|coin-trade-rules', tip: 'Arm real trading, limits, take-profit / stop / trailing / rug-guard rules' },
    { l: 'Auto entry', i: '🚀', via: 'Auto|Auto entry|coin-auto', tip: 'Verified-only early entries (you approve every real buy)' },
    { l: 'Hot wallet', i: '🔥', via: 'Trade|Hot wallet|coin-hot-wallet', tip: 'Optional unattended auto-sign with a throwaway wallet (high risk, off by default)' },
    { l: 'Paper wallet', i: '🧾', via: 'Paper|Paper wallet|coin-paper', tip: 'Practise with virtual money' },
    { l: 'Perps', i: '📉', open: 'coin-perps', tip: 'Long / short markets, pump and fall signals, trading on your own Hyperliquid account' },
    { l: 'Risk desk', i: '🛡', open: 'coin-risk', tip: 'Portfolio risk of your paper positions: 24 h VaR / ES, component VaR, correlation, liquidity-adjusted VaR, stress tests, vol-target sizing and limits' },
  ] },
  { id: 'cnrTrack', cap: 'Track', big: [{ l: 'Journal', i: '📒', via: 'Journal|Journal|coin-journal', tip: 'Every coin trade recorded automatically, live P/L and stats' }], small: [
    { l: 'Whale tracker', i: '🐋', via: 'Whales|Whale tracker|coin-whales', tip: 'Big wallets, their coins and moves 24/7, plus smart money' },
    { l: 'Alerts', i: '🔔', via: 'Tools|Alerts|coin-alerts', tip: 'Price, volume, liquidity and safety alerts' },
    { l: 'Trade log', i: '📜', via: 'Trade|Trade log|coin-trade-log', tip: 'Every real transaction with explorer links' },
  ] },
  { id: 'cnrMore', cap: 'More', big: [], small: [
    { l: 'Calculator', i: '🧮', via: 'Tools|Calculator|coin-calc', tip: 'Position size and P/L from risk, stop, tax and slippage' },
    { l: 'Recover funds', i: '🛟', via: 'Forensics|Recover funds|coin-recover-ui', tip: 'Legitimate recovery of your own stuck funds (read-only analysis)' },
    { l: 'BTC lookup', i: '₿', via: 'Explorers|BTC lookup', tip: 'Bitcoin address / transaction lookup' },
    { l: 'Settings', i: '⚙', coin: 'settings', tip: 'API keys, scan depth, refresh, live source status' },
    { l: 'Tour', i: '🧭', coin: 'tour', tip: 'Animated tour of every Coin tool (about a minute)' },
  ] },
];
const rbtn = (x: RItem, big: boolean) =>
  `<button class="${big ? 'rbig' : 'cnr-s'}"${x.coin ? ` data-coin="${x.coin}"` : x.open ? ` data-coin="open" data-key="${x.open}"` : ` data-cnr="${x.via}"`}${x.coin === 'tour' ? ' id="cnTourBtn"' : ''} title="${x.tip}"><span>${x.i}</span>${x.l}</button>`;
const RIBBON = RGROUPS.map(
  (g) => `<div class="rgroup" id="${g.id}" data-cnr-group><div class="rrow">${g.big.map((x) => rbtn(x, true)).join('')}${g.small.length ? `<div class="cnr-grid">${g.small.map((x) => rbtn(x, false)).join('')}</div>` : ''}</div><div class="rcap">${g.cap}</div></div>`,
).join('');
const RIBBON_CSS = `.cnr-grid{display:grid;grid-auto-flow:column;grid-template-rows:repeat(3,auto);gap:1px 2px;align-content:center}
.cnr-s{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 7px;background:transparent;border:1px solid transparent;border-radius:4px;color:var(--text);font-size:11px;white-space:nowrap;cursor:pointer}
.cnr-s span{font-size:12px;width:15px;text-align:center}
.cnr-s:hover{background:#2c1d14;border-color:var(--border);filter:none}
[data-rpane="coin"]>.rgroup.cnr-hidden{display:none!important}`;

/** Presses the (hidden) satellite button behind a curated one; falls back to opening its window by key. */
function pressOriginal(pane: HTMLElement, via: string): void {
  const [cap, label, key] = via.split('|');
  const norm = (x: string | null | undefined) => (x ?? '').replace(/\s+/g, ' ').trim();
  for (const g of Array.from(pane.querySelectorAll<HTMLElement>(':scope > .rgroup:not([data-cnr-group])'))) {
    if (norm(g.querySelector('.rcap')?.textContent) !== cap) continue;
    const b = Array.from(g.querySelectorAll<HTMLElement>('button')).find((x) => norm(x.textContent).endsWith(label));
    if (b) return void b.click();
  }
  if (key) openMini(key);
}

export function mountCoin(): void {
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const reg = (key: string, title: string, build: (b: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build } }));
  reg('coin-scanner', '🪙 Coin scanner — DEX tokens, anti-honeypot deep scan, safety / momentum / hold scores', buildScanner);
  reg('coin-check', '🛡 Token check — deep anti-honeypot scan', buildCheck);
  reg('coin-settings', '⚙ Coin settings', buildSettings);
  const open = openMini;
  // Other modules (Pump, Paper, Whales, Explorer) open a token in the scanner drawer.
  const onOpen = (e: Event) => {
    const d = (e as CustomEvent<{ chainId?: string; address?: string; tab?: string }>).detail;
    if (d?.chainId && d.address) void openToken(String(d.chainId), String(d.address), typeof d.tab === 'string' ? d.tab : undefined);
  };
  document.addEventListener('trademax:coin-open', onOpen);
  window.addEventListener('trademax:coin-open', onOpen);
  document.addEventListener('trademax:coin-watch-add', () => {
    syncWatch();
    for (const v of views) v.drawnVer = undefined;
    schedule();
  });
  // 'trademax:coin-discover-all' (the main chart's DEX pool list asks): every switched-on source of every discovery mode,
  // in the background, into the shared coin list (src/coin/universe.ts). At most once per 5 min; answers are cached.
  let allAt = 0;
  let allBusy = false;
  window.addEventListener('trademax:coin-discover-all', () => {
    if (allBusy || Date.now() - allAt < 5 * 60_000) return;
    allBusy = true;
    allAt = Date.now();
    void (async () => {
      for (const m of ['trending', 'new', 'launchpads'] as const) {
        try {
          noteCoins(await discover(m, undefined, false));
        } catch {
          /* one mode failing must not stop the others */
        }
      }
    })().finally(() => (allBusy = false));
  });
  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  pane.innerHTML = RIBBON;
  const rs = document.createElement('style');
  rs.textContent = RIBBON_CSS;
  document.head.append(rs);
  // Satellite groups arrive later (and are re-added if removed): keep them hidden and out of ribbon-fit.
  const hideOriginals = () => {
    for (const g of Array.from(pane.querySelectorAll<HTMLElement>(':scope > .rgroup'))) {
      if (g.hasAttribute('data-cnr-group') || g.classList.contains('rfit-more') || g.classList.contains('cnr-hidden')) continue;
      g.classList.add('cnr-hidden');
      g.dataset.rfitPin = '1';
    }
  };
  hideOriginals();
  new MutationObserver(hideOriginals).observe(pane, { childList: true });
  // First visit to the Coin tab: offer the animated Coin tour once.
  const offer = () => setTimeout(() => !pane.hidden && offerCoinTourOnce(), 700);
  document.querySelector<HTMLElement>('.rtab[data-rtab="coin"]')?.addEventListener('click', offer);
  if (!pane.hidden && document.querySelector('.rtab[data-rtab="coin"].active')) setTimeout(offer, 2500);
  const onRibbon = (e: Event) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>('[data-cnr]');
    if (r) return pressOriginal(pane, r.dataset.cnr ?? '');
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-coin]');
    if (!b || b.closest('.cnr-hidden')) return;
    const k = b.dataset.coin;
    if (k === 'tour') return runTour(COIN_TOUR);
    if (k === 'open' && b.dataset.key) return open(b.dataset.key);
    if (k === 'check') return open('coin-check');
    if (k === 'settings') return open('coin-settings');
    if (k === 'chart') return open('coin-chart');
    if (k === 'trending' || k === 'new' || k === 'launchpads' || k === 'watchlist') {
      const changed = cfg.mode !== k;
      cfg.mode = k;
      saveCfg();
      for (const v of views) if (v.kind === 'scanner') v.body.querySelectorAll<HTMLElement>('[data-mode]').forEach((x) => x.classList.toggle('on', x.dataset.mode === cfg.mode));
      open('coin-scanner');
      if (changed || !order.length) void runScan();
      return;
    }
    open('coin-scanner');
  };
  pane.addEventListener('click', onRibbon);
  // Narrow windows: ribbon-fit moves overflowing groups into a More menu on document.body, outside this pane.
  document.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest?.('.rfit-menu [data-cnr-group]')) onRibbon(e);
  });
}
