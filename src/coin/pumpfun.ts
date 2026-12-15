/**
 * pump.fun (Solana meme-coin launchpad) for the Coin scanner: PumpPortal data-socket parsing, bonding-curve maths and
 * launchpad naming. Pure logic plus a small reconnecting socket client with an injectable WebSocket (testable).
 *
 * Source facts (verified live 2026-12-14 from Node with `Origin: https://example.com`):
 *  - wss://pumpportal.fun/api/data accepts a foreign Origin; {"method":"subscribeNewToken"} and
 *    {"method":"subscribeMigration"} are free without a key; {"method":"subscribeTokenTrade"} needs a funded API key
 *    (answers "only available when connecting with an API key funded with at least 0.02 SOL") so it is not used.
 *  - pump.fun's own frontend API (frontend-api-v3.pump.fun) answers 403 "Not allowed by CORS" to a foreign Origin and
 *    404 without one, so it is not used.
 *
 * Bonding curve (pump.fun's standard curve, constant product, fees ignored): virtual reserves start at 30 SOL and
 * 1,073,000,000 tokens; 793,100,000 tokens are sold along the curve, then it completes and the token migrates
 * (today to PumpSwap; older tokens went to Raydium). The progress shown is an estimate.
 */
import type { TokenPair } from './parsers';

export const PUMPPORTAL_WS = 'wss://pumpportal.fun/api/data';
const V_TOKENS0 = 1_073_000_000;
const V_SOL0 = 30;
const CURVE_TOKENS = 793_100_000;
const K = V_TOKENS0 * V_SOL0;
const SUPPLY = 1_000_000_000;

const clamp = (n: number) => Math.max(0, Math.min(100, n));
/** Curve progress 0..100 from the virtual token reserve PumpPortal reports. */
export function curveProgressFromVTokens(vTokens: number): number | undefined {
  if (!(vTokens > 0)) return undefined;
  return clamp(((V_TOKENS0 - vTokens) / CURVE_TOKENS) * 100);
}
/** Curve progress 0..100 from the market cap in SOL (1B supply): price = vSol / vTokens and vSol·vTokens = k. */
export function curveProgressFromMcapSol(mcapSol: number): number | undefined {
  if (!(mcapSol > 0)) return undefined;
  const p = mcapSol / SUPPLY;
  return curveProgressFromVTokens(Math.sqrt(K / p));
}
/** Market cap in SOL at which the curve completes (≈ 411 SOL). */
export const CURVE_DONE_MCAP_SOL = (K / (V_TOKENS0 - CURVE_TOKENS) ** 2) * SUPPLY;

export interface PumpLaunch {
  mint: string;
  name: string;
  symbol: string;
  creator: string;
  /** Metadata URI (IPFS / worker JSON); not fetched by the scanner. */
  uri?: string;
  /** Date.now() when the create (or migrate) event arrived. */
  seenAt: number;
  marketCapSol?: number;
  progress?: number;
  initialBuySol?: number;
  /** Set when a migration event arrived for this mint. */
  migratedAt?: number;
  migratedPool?: string;
}

export type PumpMsg = { kind: 'create'; launch: PumpLaunch } | { kind: 'migrate'; mint: string; pool?: string } | { kind: 'ack'; text: string } | { kind: 'other' };

const o = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const s = (v: unknown) => (typeof v === 'string' ? v : '');
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);
const isMint = (m: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m);

/** One PumpPortal message (string or parsed JSON). Total: anything unexpected is { kind: 'other' }. */
export function parsePumpPortal(raw: unknown, now = Date.now()): PumpMsg {
  let v = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return { kind: 'other' };
    }
  }
  const m = o(v);
  if (!m) return { kind: 'other' };
  if (typeof m.message === 'string' && !m.mint) return { kind: 'ack', text: m.message };
  const mint = s(m.mint);
  if (!isMint(mint)) return { kind: 'other' };
  const tx = s(m.txType).toLowerCase();
  if (tx === 'migrate' || tx === 'migration' || s(m.method).toLowerCase() === 'migrate') return { kind: 'migrate', mint, pool: s(m.pool) || undefined };
  if (tx !== 'create') return { kind: 'other' };
  const vTok = n(m.vTokensInBondingCurve);
  const launch: PumpLaunch = {
    mint,
    name: s(m.name).slice(0, 80) || mint.slice(0, 6),
    symbol: s(m.symbol).slice(0, 24) || '?',
    creator: s(m.traderPublicKey),
    seenAt: now,
  };
  if (s(m.uri)) launch.uri = s(m.uri);
  const mc = n(m.marketCapSol);
  if (mc !== undefined) launch.marketCapSol = mc;
  const pr = vTok !== undefined ? curveProgressFromVTokens(vTok) : mc !== undefined ? curveProgressFromMcapSol(mc) : undefined;
  if (pr !== undefined) launch.progress = pr;
  const ib = n(m.solAmount);
  if (ib !== undefined) launch.initialBuySol = ib;
  return { kind: 'create', launch };
}

// ── Launchpad naming ───────────────────────────────────────────────────────

const LAUNCHPADS: Record<string, string> = {
  'pump.fun': 'pump.fun',
  pumpfun: 'pump.fun',
  'pump-fun': 'pump.fun',
  'met-dbc': 'Meteora DBC',
  'meteora-dbc': 'Meteora DBC',
  dbc: 'Meteora DBC',
  'raydium-launchlab': 'LaunchLab',
  launchlab: 'LaunchLab',
  'letsbonk.fun': 'LetsBonk',
  'letsbonk-fun': 'LetsBonk',
  letsbonk: 'LetsBonk',
  bonk: 'LetsBonk',
  moonshot: 'Moonshot',
  moonit: 'Moonshot',
  'boop.fun': 'Boop',
  'boop-fun': 'Boop',
  boop: 'Boop',
  believe: 'Believe',
  'bags.fm': 'Bags',
  'bags-fm': 'Bags',
  bags: 'Bags',
  'four-meme': 'four.meme',
  fourmeme: 'four.meme',
  'four.meme': 'four.meme',
  clanker: 'Clanker',
  'clanker-solana': 'Clanker',
  zora: 'Zora',
  metadao: 'MetaDAO',
  heaven: 'Heaven',
  stonkfun: 'stonk.fun',
  'virtuals-solana': 'Virtuals',
};
/** Display name for a launchpad id as Jupiter / GeckoTerminal / DexScreener spell it (unknown ids pass through). */
export function launchpadName(id: string | undefined): string | undefined {
  if (!id) return undefined;
  return LAUNCHPADS[id.toLowerCase()] ?? id;
}
/** DexScreener / GeckoTerminal dex ids that are a launchpad's own bonding curve (not yet migrated). */
const CURVE_DEX: Record<string, string> = { pumpfun: 'pump.fun', 'pump-fun': 'pump.fun', moonshot: 'Moonshot', moonit: 'Moonshot', launchlab: 'LaunchLab', 'raydium-launchlab': 'LaunchLab', 'meteora-dbc': 'Meteora DBC', meteoradbc: 'Meteora DBC', dbc: 'Meteora DBC', raydiumlaunchlab: 'LaunchLab', 'boop-fun': 'Boop', 'letsbonk-fun': 'LetsBonk', 'four-meme': 'four.meme', fourmeme: 'four.meme' };
/** Where a graduated token trades, from its deepest pair's dex id. */
const VENUE: Record<string, string> = { pumpswap: 'PumpSwap', 'pump-swap': 'PumpSwap', raydium: 'Raydium', 'raydium-cp': 'Raydium', 'raydium-clmm': 'Raydium', meteora: 'Meteora', 'meteora-damm-v2': 'Meteora', meteoradammv2: 'Meteora', meteoradamm: 'Meteora', 'meteora-dlmm': 'Meteora', orca: 'Orca', pancakeswap: 'PancakeSwap', uniswap: 'Uniswap' };
export const curveDexLaunchpad = (dexId: string): string | undefined => CURVE_DEX[dexId.toLowerCase()];
export const venueName = (dexId: string): string => VENUE[dexId.toLowerCase()] ?? dexId;
/** pump.fun mints are vanity addresses ending in "pump". */
export const looksPumpMint = (mint: string) => /pump$/.test(mint);

/**
 * Launchpad / curve facts for a resolved pair, from its dex id (curve vs migrated) and what the sources said.
 * solUsd turns the USD market cap into SOL for the pump.fun progress estimate.
 */
export function curveOf(p: Pick<TokenPair, 'dexId' | 'address' | 'mcap' | 'fdv' | 'chainId' | 'launchpad' | 'curve'>, solUsd: number): { launchpad?: string; curve?: TokenPair['curve'] } {
  const onCurve = curveDexLaunchpad(p.dexId);
  const pumpish = p.chainId === 'solana' && (p.launchpad === 'pump.fun' || looksPumpMint(p.address));
  const launchpad = p.launchpad ?? onCurve ?? (pumpish && /^pump/i.test(p.dexId) ? 'pump.fun' : undefined);
  // A source that saw the graduation (Jupiter graduatedPool, a PumpPortal migrate event) wins over a lingering curve pair.
  if (p.curve?.complete) return { launchpad, curve: { ...p.curve, progress: 100, migratedTo: (onCurve ? undefined : p.dexId && p.dexId !== 'launchpad' ? venueName(p.dexId) : undefined) ?? p.curve.migratedTo } };
  if (onCurve) {
    const mc = p.mcap || p.fdv;
    const progress = onCurve === 'pump.fun' && solUsd > 0 && mc > 0 ? curveProgressFromMcapSol(mc / solUsd) : p.curve?.progress;
    return { launchpad, curve: { complete: false, ...(progress !== undefined ? { progress } : {}) } };
  }
  const traded = p.dexId && p.dexId !== 'launchpad' ? venueName(p.dexId) : undefined;
  // Only pump.fun's own venues prove a graduation; Zora / Clanker coins trade on a normal DEX from the start.
  if (launchpad === 'pump.fun' && /^(pumpswap|pump-swap|raydium)/i.test(p.dexId)) return { launchpad, curve: { complete: true, progress: 100, migratedTo: traded } };
  return { launchpad, curve: p.curve };
}

/** Short human text for the row / drawer: "on curve 37%", "migrated → PumpSwap". */
export function curveText(c: TokenPair['curve'] | undefined): string {
  if (!c) return '';
  if (c.complete) return `migrated${c.migratedTo ? ` → ${c.migratedTo}` : ''}`;
  return `on curve${c.progress !== undefined ? ` ${Math.round(c.progress)}%` : ''}`;
}

// ── Reconnecting PumpPortal client ────────────────────────────────────────

export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

/** Reconnect delay after `attempt` consecutive failures: 1 s, 2 s, 4 s … capped at 60 s. */
export const backoffMs = (attempt: number) => Math.min(60_000, 1000 * 2 ** Math.max(0, attempt));

/**
 * Live pump.fun launches and migrations from PumpPortal's free data socket. Keeps the newest `cap` launches (by mint).
 * start() / stop() are idempotent; stop() closes the socket and cancels any pending reconnect.
 */
export class PumpPortalFeed {
  readonly launches = new Map<string, PumpLaunch>();
  status: { ok: boolean; at: number; error?: string; connected: boolean } = { ok: false, at: 0, connected: false };
  private ws: SocketLike | undefined;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  constructor(
    private readonly open: (url: string) => SocketLike,
    private readonly onChange: (kind: 'create' | 'migrate' | 'status') => void,
    private readonly cap = 300,
  ) {}
  get active(): boolean {
    return this.running;
  }
  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }
  stop(): void {
    this.running = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onclose = ws.onerror = ws.onmessage = ws.onopen = null;
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
    this.status = { ...this.status, connected: false };
  }
  /** Newest first. */
  list(): PumpLaunch[] {
    return [...this.launches.values()].sort((a, b) => b.seenAt - a.seenAt);
  }
  /** Feed one message (also used by tests). */
  handle(raw: unknown, now = Date.now()): void {
    const m = parsePumpPortal(raw, now);
    if (m.kind === 'create') {
      const old = this.launches.get(m.launch.mint);
      this.launches.set(m.launch.mint, old?.migratedAt ? { ...m.launch, migratedAt: old.migratedAt, migratedPool: old.migratedPool } : m.launch);
      this.trim();
      this.onChange('create');
    } else if (m.kind === 'migrate') {
      const old = this.launches.get(m.mint);
      this.launches.set(m.mint, { ...(old ?? { mint: m.mint, name: '', symbol: '', creator: '', seenAt: now }), migratedAt: now, migratedPool: m.pool });
      this.trim();
      this.onChange('migrate');
    }
  }
  private trim() {
    if (this.launches.size <= this.cap) return;
    const drop = this.list().slice(this.cap);
    for (const l of drop) this.launches.delete(l.mint);
  }
  private connect() {
    if (!this.running) return;
    let ws: SocketLike;
    try {
      ws = this.open(PUMPPORTAL_WS);
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e));
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.status = { ok: true, at: Date.now(), connected: true };
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      ws.send(JSON.stringify({ method: 'subscribeMigration' }));
      this.onChange('status');
    };
    ws.onmessage = (ev) => this.handle(ev.data);
    ws.onerror = () => {
      this.status = { ...this.status, ok: false, error: 'socket error', at: Date.now() };
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.fail(this.status.error ?? 'closed');
    };
  }
  private fail(error: string) {
    this.status = { ok: false, at: Date.now(), error, connected: false };
    this.onChange('status');
    if (!this.running) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.connect();
    }, backoffMs(this.attempt++));
  }
}
