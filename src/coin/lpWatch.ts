/**
 * LP tracking and detection for watched DEX pairs:
 *  - liquidity history per pair (DexScreener pairs endpoint polled every 30–60 s, kept in localStorage);
 *  - detection of sudden liquidity drops (rug / LP removal) and LP adds, price-adjusted: in a constant-product pool
 *    the USD value of the pool moves with √(price ratio) from trading alone, so only the part not explained by price
 *    is treated as liquidity added or removed;
 *  - LP lock / burn status from GoPlus lp_holders (locked %, burned %, largest unlocked holder);
 *  - LP Mint / Burn events on EVM chains from Blockscout's keyless logs API (Uniswap V2 / V3 topics), when the chain
 *    has a Blockscout instance; otherwise it falls back to the price-adjusted liquidity series;
 *  - a new-pool feed (GeckoTerminal new_pools) with initial liquidity.
 * Alerts go to subscribed sinks (the UI's toast / sound and the app's notification outbox). Nothing here trades.
 */
import { getJson } from './api';
import { isBurnAddress, parseDexPairs, type Holder, type Security, type TokenPair } from './parsers';

export interface LpPoint {
  t: number;
  liq: number;
  price: number;
}

export interface WatchedPair {
  chainId: string;
  pairAddress: string;
  /** Base token address. */
  address: string;
  symbol: string;
  quoteSymbol: string;
  dexId: string;
  addedAt: number;
}

export type LpAlertKind = 'rug' | 'drop' | 'add' | 'unlocked' | 'mint' | 'burn' | 'newpool';

export interface LpAlert {
  id: string;
  t: number;
  kind: LpAlertKind;
  level: 'danger' | 'warn' | 'info';
  key: string;
  symbol: string;
  text: string;
}

export interface DetectCfg {
  /** Price-adjusted drop (percent) within the window that raises an alert (default 30). */
  dropPct: number;
  /** Drop that counts as a rug / LP removal (default 60). */
  rugPct: number;
  /** Price-adjusted rise that counts as an LP add (default 25). */
  addPct: number;
  /** Look-back window, minutes (default 10). */
  windowMin: number;
}

export const DEFAULT_DETECT: DetectCfg = { dropPct: 30, rugPct: 60, addPct: 25, windowMin: 10 };

export const pairKey = (chainId: string, pairAddress: string) => `${chainId}:${pairAddress.toLowerCase()}`;

/** Liquidity change not explained by the price move: (L1 / L0) ÷ √(P1 / P0) − 1, in percent. */
export function adjustedChangePct(a: LpPoint, b: LpPoint): number {
  if (!(a.liq > 0)) return b.liq > 0 ? Infinity : 0;
  const raw = b.liq / a.liq;
  const explained = a.price > 0 && b.price > 0 ? Math.sqrt(b.price / a.price) : 1;
  return (raw / explained - 1) * 100;
}

export interface LpEvent {
  kind: 'rug' | 'drop' | 'add';
  /** Price-adjusted change, percent. */
  adjPct: number;
  /** Raw liquidity change, percent. */
  rawPct: number;
  fromLiq: number;
  toLiq: number;
  minutes: number;
}

/**
 * Checks the newest point against every point within the window and reports the strongest price-adjusted move
 * (drop beats add). undefined = nothing unusual.
 */
export function detectLp(hist: readonly LpPoint[], cfg: DetectCfg = DEFAULT_DETECT): LpEvent | undefined {
  if (hist.length < 2) return undefined;
  const last = hist[hist.length - 1];
  const from = last.t - cfg.windowMin * 60_000;
  let worst: { p: LpPoint; adj: number } | undefined;
  let best: { p: LpPoint; adj: number } | undefined;
  for (let i = hist.length - 2; i >= 0 && hist[i].t >= from; i--) {
    const adj = adjustedChangePct(hist[i], last);
    if (!worst || adj < worst.adj) worst = { p: hist[i], adj };
    if (!best || adj > best.adj) best = { p: hist[i], adj };
  }
  const ev = (kind: LpEvent['kind'], x: { p: LpPoint; adj: number }): LpEvent => ({
    kind,
    adjPct: x.adj,
    rawPct: x.p.liq > 0 ? (last.liq / x.p.liq - 1) * 100 : 0,
    fromLiq: x.p.liq,
    toLiq: last.liq,
    minutes: (last.t - x.p.t) / 60_000,
  });
  if (worst && worst.adj <= -cfg.rugPct) return ev('rug', worst);
  if (worst && worst.adj <= -cfg.dropPct) return ev('drop', worst);
  if (best && best.adj >= cfg.addPct) return ev('add', best);
  return undefined;
}

// ── LP lock / burn status ──────────────────────────────────────────────────────────────────────────────────────

export interface LockStatus {
  known: boolean;
  lockedPct: number;
  burnedPct: number;
  /** Locked + burned. */
  safePct: number;
  unlockedPct: number;
  /** Largest holder of LP tokens that is neither locked nor a burn address. */
  topUnlocked?: Holder;
  /** Lockers named by GoPlus tags (e.g. "UNCX", "PinkLock"). */
  lockers: string[];
  verdict: 'locked' | 'partial' | 'unlocked' | 'unknown';
  text: string;
}

export function lockStatus(sec?: Pick<Security, 'lpHolders' | 'lpLockedPct'>): LockStatus {
  const hs = sec?.lpHolders ?? [];
  if (!hs.length) {
    if (sec?.lpLockedPct !== undefined) {
      const s = Math.min(100, sec.lpLockedPct);
      const verdict = s >= 90 ? 'locked' : s >= 50 ? 'partial' : 'unlocked';
      return { known: true, lockedPct: s, burnedPct: 0, safePct: s, unlockedPct: 100 - s, lockers: [], verdict, text: `${Math.round(s)}% of LP locked / burned (provider total).` };
    }
    return { known: false, lockedPct: 0, burnedPct: 0, safePct: 0, unlockedPct: 0, lockers: [], verdict: 'unknown', text: 'No LP holder data for this token (provider does not cover it).' };
  }
  let burned = 0;
  let locked = 0;
  const lockers = new Set<string>();
  let top: Holder | undefined;
  for (const h of hs) {
    if (isBurnAddress(h.address)) burned += h.pct;
    else if (h.locked) {
      locked += h.pct;
      if (h.tag) lockers.add(h.tag);
    } else if (!top || h.pct > top.pct) top = h;
  }
  burned = Math.min(100, burned);
  locked = Math.min(100 - burned, locked);
  const safe = burned + locked;
  const verdict: LockStatus['verdict'] = safe >= 90 ? 'locked' : safe >= 50 ? 'partial' : 'unlocked';
  const topTxt = top && top.pct > 5 ? ` Largest unlocked LP holder ${top.address.slice(0, 6)}…${top.address.slice(-4)} has ${Math.round(top.pct)}%${top.isContract ? ' (contract)' : ' (wallet: can remove liquidity)'}.` : '';
  return {
    known: true,
    lockedPct: locked,
    burnedPct: burned,
    safePct: safe,
    unlockedPct: Math.max(0, 100 - safe),
    topUnlocked: top,
    lockers: [...lockers],
    verdict,
    text: `${Math.round(burned)}% burned · ${Math.round(locked)}% locked${lockers.size ? ` (${[...lockers].join(', ')})` : ''}.${topTxt}`,
  };
}

// ── LP Mint / Burn events (Blockscout, keyless) ───────────────────────────────────────────────────────────────

/** Blockscout instances that answer the keyless v2 API with CORS (eth + optimism verified; others best effort). */
export const BLOCKSCOUT: Record<string, string> = {
  ethereum: 'eth.blockscout.com',
  optimism: 'optimism.blockscout.com',
  base: 'base.blockscout.com',
  arbitrum: 'arbitrum.blockscout.com',
  polygon: 'polygon.blockscout.com',
  celo: 'celo.blockscout.com',
};

export const TOPIC = {
  v2Mint: '0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f',
  v2Burn: '0xdccd412f0b1252819cb1fd330b93224ca42612892bb3f4f789976e6d81936496',
  v3Mint: '0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde',
  v3Burn: '0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c',
} as const;

export interface LpLog {
  t: number;
  kind: 'mint' | 'burn';
  tx: string;
  block: number;
  /** Raw token amounts (decimal strings, base units) when Blockscout decoded the event. */
  amount0?: string;
  amount1?: string;
}

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

/** Blockscout /api/v2/addresses/{pair}/logs → LP Mint / Burn events (newest first). Total: bad input → []. */
export function parseLpLogs(raw: unknown): LpLog[] {
  const out: LpLog[] = [];
  for (const x of arr(obj(raw)?.items)) {
    const it = obj(x);
    if (!it) continue;
    const t0 = str(arr(it.topics)[0]).toLowerCase();
    const kind = t0 === TOPIC.v2Mint || t0 === TOPIC.v3Mint ? 'mint' : t0 === TOPIC.v2Burn || t0 === TOPIC.v3Burn ? 'burn' : undefined;
    if (!kind) continue;
    const params = arr(obj(it.decoded)?.parameters).map(obj);
    const val = (n: string) => str(params.find((p) => p?.name === n)?.value) || undefined;
    const t = Date.parse(str(it.block_timestamp));
    out.push({ t: Number.isFinite(t) ? t : 0, kind, tx: str(it.transaction_hash) || str(it.tx_hash), block: Number(it.block_number) || 0, amount0: val('amount0'), amount1: val('amount1') });
  }
  return out.sort((a, b) => b.t - a.t);
}

export async function fetchLpLogs(chainId: string, pairAddress: string): Promise<{ logs: LpLog[]; source?: string; error?: string }> {
  const host = BLOCKSCOUT[chainId];
  if (!host || !/^0x[0-9a-fA-F]{40}$/.test(pairAddress)) return { logs: [], error: 'No keyless log source for this chain: using the liquidity series only.' };
  try {
    return { logs: parseLpLogs(await getJson(`https://${host}/api/v2/addresses/${pairAddress}/logs`, 60_000)), source: `Blockscout (${host})` };
  } catch (e) {
    return { logs: [], error: `Blockscout unavailable (${e instanceof Error ? e.message : String(e)}): using the liquidity series only.` };
  }
}

// ── Store (localStorage) ───────────────────────────────────────────────────────────────────────────────────────

export interface LpState {
  pairs: WatchedPair[];
  hist: Record<string, LpPoint[]>;
  alerts: LpAlert[];
  /** Mint / burn tx hashes already alerted, per pair. */
  seenLogs: Record<string, string[]>;
  cfg: DetectCfg & { pollSec: number; sound: boolean };
}

export const LP_STORE_KEY = 'trademax.coin.lpwatch.v1';
export const MAX_POINTS = 2000;
export const MAX_ALERTS = 200;

export interface KV {
  get(k: string): string | null;
  set(k: string, v: string): void;
}
export const localKV = (): KV | undefined => {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    return { get: (k) => localStorage.getItem(k), set: (k, v) => localStorage.setItem(k, v) };
  } catch {
    return undefined;
  }
};

export const emptyLpState = (): LpState => ({ pairs: [], hist: {}, alerts: [], seenLogs: {}, cfg: { ...DEFAULT_DETECT, pollSec: 45, sound: true } });

export function loadLpState(kv: KV | undefined = localKV()): LpState {
  const d = emptyLpState();
  try {
    const s = JSON.parse(kv?.get(LP_STORE_KEY) ?? '') as Partial<LpState>;
    return { pairs: Array.isArray(s.pairs) ? s.pairs : [], hist: s.hist ?? {}, alerts: Array.isArray(s.alerts) ? s.alerts : [], seenLogs: s.seenLogs ?? {}, cfg: { ...d.cfg, ...(s.cfg ?? {}) } };
  } catch {
    return d;
  }
}

export function saveLpState(s: LpState, kv: KV | undefined = localKV()): void {
  try {
    kv?.set(LP_STORE_KEY, JSON.stringify(s));
  } catch {
    // Quota: drop the oldest half of every history and retry once.
    for (const k of Object.keys(s.hist)) s.hist[k] = s.hist[k].slice(-Math.floor(MAX_POINTS / 2));
    try {
      kv?.set(LP_STORE_KEY, JSON.stringify(s));
    } catch {
      /* give up silently: in-memory state still works */
    }
  }
}

/** Appends a point (dropping exact repeats within 5 s) and trims the history. */
export function pushPoint(hist: LpPoint[], p: LpPoint, max = MAX_POINTS): LpPoint[] {
  const last = hist[hist.length - 1];
  if (last && p.t - last.t < 5_000) hist[hist.length - 1] = p;
  else hist.push(p);
  if (hist.length > max) hist.splice(0, hist.length - max);
  return hist;
}

// ── Watcher ────────────────────────────────────────────────────────────────────────────────────────────────────

export type AlertSink = (a: LpAlert) => void;

const fmtUsd = (x: number) => (x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}k` : `$${Math.round(x)}`);

export function alertText(sym: string, e: LpEvent): string {
  const head = e.kind === 'rug' ? 'RUG / LP REMOVED' : e.kind === 'drop' ? 'Liquidity drop' : 'LP added';
  return `${head} · ${sym}: ${fmtUsd(e.fromLiq)} → ${fmtUsd(e.toLiq)} in ${Math.max(1, Math.round(e.minutes))} min (${e.adjPct > 0 ? '+' : ''}${e.adjPct.toFixed(0)}% after removing the price effect).`;
}

/** Polls watched pairs, records history, raises alerts. One instance per app (see `lpWatcher()`). */
export class LpWatcher {
  state: LpState;
  private sinks = new Set<AlertSink>();
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private logTick = 0;
  lastPoll = 0;
  lastError?: string;
  /** Latest DexScreener snapshot per pair key. */
  snap = new Map<string, TokenPair>();

  constructor(
    private readonly kv: KV | undefined = localKV(),
    private readonly now: () => number = Date.now,
  ) {
    this.state = loadLpState(kv);
  }

  onAlert(f: AlertSink): () => void {
    this.sinks.add(f);
    return () => this.sinks.delete(f);
  }
  onChange(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }
  private changed(): void {
    saveLpState(this.state, this.kv);
    for (const f of this.listeners) f();
  }
  /** Saves after an outside edit of `state` (settings, cleared log) and notifies listeners. */
  persist(): void {
    this.changed();
  }

  isWatched(chainId: string, pairAddress: string): boolean {
    const k = pairKey(chainId, pairAddress);
    return this.state.pairs.some((p) => pairKey(p.chainId, p.pairAddress) === k);
  }

  watch(p: Pick<TokenPair, 'chainId' | 'pairAddress' | 'address' | 'symbol' | 'quoteSymbol' | 'dexId'> & Partial<Pick<TokenPair, 'liquidityUsd' | 'priceUsd'>>): void {
    if (this.isWatched(p.chainId, p.pairAddress)) return;
    this.state.pairs.push({ chainId: p.chainId, pairAddress: p.pairAddress, address: p.address, symbol: p.symbol, quoteSymbol: p.quoteSymbol, dexId: p.dexId, addedAt: this.now() });
    const k = pairKey(p.chainId, p.pairAddress);
    if (p.liquidityUsd && p.priceUsd) this.state.hist[k] = pushPoint(this.state.hist[k] ?? [], { t: this.now(), liq: p.liquidityUsd, price: p.priceUsd });
    this.changed();
  }

  unwatch(chainId: string, pairAddress: string): void {
    const k = pairKey(chainId, pairAddress);
    this.state.pairs = this.state.pairs.filter((p) => pairKey(p.chainId, p.pairAddress) !== k);
    delete this.state.hist[k];
    delete this.state.seenLogs[k];
    this.snap.delete(k);
    this.changed();
  }

  raise(a: Omit<LpAlert, 'id' | 't'> & { t?: number }): LpAlert {
    const al: LpAlert = { ...a, t: a.t ?? this.now(), id: `${a.key}|${a.kind}|${a.t ?? this.now()}` };
    this.state.alerts.unshift(al);
    if (this.state.alerts.length > MAX_ALERTS) this.state.alerts.length = MAX_ALERTS;
    for (const f of this.sinks) {
      try {
        f(al);
      } catch {
        /* a sink failing must not stop the others */
      }
    }
    return al;
  }

  /** Records a snapshot for each pair, runs detection; returns the alerts raised. */
  ingest(pairs: readonly TokenPair[]): LpAlert[] {
    const out: LpAlert[] = [];
    const t = this.now();
    for (const w of this.state.pairs) {
      const k = pairKey(w.chainId, w.pairAddress);
      const p = pairs.find((x) => pairKey(x.chainId, x.pairAddress) === k);
      if (!p) continue;
      this.snap.set(k, p);
      const h = pushPoint(this.state.hist[k] ?? [], { t, liq: p.liquidityUsd, price: p.priceUsd });
      this.state.hist[k] = h;
      const ev = detectLp(h, this.state.cfg);
      if (!ev) continue;
      // One alert per kind per window.
      const recent = this.state.alerts.find((a) => a.key === k && a.kind === ev.kind && t - a.t < this.state.cfg.windowMin * 60_000);
      if (recent) continue;
      out.push(this.raise({ kind: ev.kind, level: ev.kind === 'add' ? 'info' : ev.kind === 'rug' ? 'danger' : 'warn', key: k, symbol: w.symbol, text: alertText(w.symbol, ev), t }));
    }
    this.lastPoll = t;
    this.changed();
    return out;
  }

  /** Alerts for Mint / Burn logs not seen before (first call for a pair only records them). */
  ingestLogs(w: WatchedPair, logs: readonly LpLog[]): LpAlert[] {
    const k = pairKey(w.chainId, w.pairAddress);
    const first = !this.state.seenLogs[k];
    const seen = new Set(this.state.seenLogs[k] ?? []);
    const out: LpAlert[] = [];
    for (const l of logs) {
      const id = `${l.tx}:${l.kind}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (!first) out.push(this.raise({ kind: l.kind, level: l.kind === 'burn' ? 'warn' : 'info', key: k, symbol: w.symbol, text: `LP ${l.kind === 'burn' ? 'Burn (liquidity removed)' : 'Mint (liquidity added)'} · ${w.symbol} · tx ${l.tx.slice(0, 10)}…`, t: l.t || undefined }));
    }
    this.state.seenLogs[k] = [...seen].slice(-300);
    if (out.length || first) this.changed();
    return out;
  }

  /** One poll: DexScreener pairs (30 per call), and every 4th poll the Blockscout LP logs. */
  async poll(): Promise<LpAlert[]> {
    const byChain = new Map<string, string[]>();
    for (const w of this.state.pairs) byChain.set(w.chainId, [...(byChain.get(w.chainId) ?? []), w.pairAddress]);
    const got: TokenPair[] = [];
    this.lastError = undefined;
    for (const [c, list] of byChain) {
      for (let i = 0; i < list.length; i += 30) {
        try {
          got.push(...parseDexPairs(await getJson(`https://api.dexscreener.com/latest/dex/pairs/${encodeURIComponent(c)}/${list.slice(i, i + 30).map(encodeURIComponent).join(',')}`, 15_000)));
        } catch (e) {
          this.lastError = `DexScreener: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
    }
    const alerts = this.ingest(got);
    if (this.logTick++ % 4 === 0) {
      for (const w of this.state.pairs) {
        if (!BLOCKSCOUT[w.chainId]) continue;
        const r = await fetchLpLogs(w.chainId, w.pairAddress);
        if (!r.error) alerts.push(...this.ingestLogs(w, r.logs));
      }
    }
    return alerts;
  }

  start(): void {
    if (this.timer) return;
    const loop = async () => {
      if (this.state.pairs.length) await this.poll().catch(() => undefined);
      this.timer = setTimeout(loop, clampPoll(this.state.cfg.pollSec) * 1000);
    };
    this.timer = setTimeout(loop, 500);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

export const clampPoll = (s: number) => Math.max(30, Math.min(60, Number.isFinite(s) ? s : 45));

let shared: LpWatcher | undefined;
/** The app-wide watcher (started by the LP monitor mount). */
export function lpWatcher(): LpWatcher {
  shared ??= new LpWatcher();
  return shared;
}

// ── New pools ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface NewPoolRow {
  pair: TokenPair;
  ageMin: number;
  /** Initial-liquidity flag. */
  liqFlag: 'tiny' | 'low' | 'ok';
  lock?: LockStatus;
}

export function newPoolRows(pools: readonly TokenPair[], now = Date.now()): NewPoolRow[] {
  return pools
    .map((p) => ({ pair: p, ageMin: p.createdAt > 0 ? (now - p.createdAt) / 60_000 : NaN, liqFlag: (p.liquidityUsd < 5_000 ? 'tiny' : p.liquidityUsd < 25_000 ? 'low' : 'ok') as NewPoolRow['liqFlag'] }))
    .sort((a, b) => (Number.isFinite(a.ageMin) ? a.ageMin : 1e12) - (Number.isFinite(b.ageMin) ? b.ageMin : 1e12));
}
