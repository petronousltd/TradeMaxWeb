/**
 * Whale tracker auto scan: finds whale wallets by itself instead of waiting for addresses.
 *
 * Every `everyMin` minutes: the trending pools of the chosen chains (GeckoTerminal) → the hottest few tokens with real
 * liquidity → each one's largest recent buyers (≥ minBuyUsd, GeckoTerminal trades) → added as "auto" wallets.
 * Rotation keeps the list fresh: an auto wallet that made no move for `staleH` hours is dropped, and when the auto
 * slots are full the quietest auto wallet makes room. Wallets you added (or imported) are never touched.
 * Read-only like the rest of the tracker: nothing trades or signs. Pure: data access comes in through deps.
 */
import type { TokenPair } from './parsers';
import type { BuyerRow, TrackedWallet, WalletState } from './whaleTracker';

export const AUTO_KEY = 'trademax.coin.whales.auto.v1';

export interface AutoScanCfg {
  on: boolean;
  /** Chains to scan (keyless holdings: Solana, Ethereum, Base, Optimism, …). */
  chains: string[];
  /** A buyer must have bought at least this much (USD) in the recent trades. */
  minBuyUsd: number;
  /** Pools below this liquidity are skipped (thin pools = noise). */
  minLiqUsd: number;
  /** Tokens per run (each costs one trades request). */
  tokensPerRun: number;
  buyersPerToken: number;
  /** Most auto wallets at once (the tracker holds 50 in all). */
  maxAuto: number;
  everyMin: number;
  /** Drop an auto wallet with no move for this long. */
  staleH: number;
}

export const DEFAULT_AUTO: AutoScanCfg = { on: true, chains: ['solana', 'ethereum', 'base'], minBuyUsd: 5000, minLiqUsd: 50_000, tokensPerRun: 3, buyersPerToken: 3, maxAuto: 25, everyMin: 20, staleH: 24 };

/** Saved settings merged over the defaults; bad values fall back. */
export function loadAutoCfg(raw: string | null | undefined): AutoScanCfg {
  try {
    const j = (JSON.parse(raw ?? '{}') ?? {}) as Partial<AutoScanCfg>;
    const n = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
    return {
      on: typeof j.on === 'boolean' ? j.on : DEFAULT_AUTO.on,
      chains: Array.isArray(j.chains) && j.chains.length && j.chains.every((c) => typeof c === 'string') ? j.chains : [...DEFAULT_AUTO.chains],
      minBuyUsd: n(j.minBuyUsd, DEFAULT_AUTO.minBuyUsd, 0, 10_000_000),
      minLiqUsd: n(j.minLiqUsd, DEFAULT_AUTO.minLiqUsd, 0, 1e10),
      tokensPerRun: Math.round(n(j.tokensPerRun, DEFAULT_AUTO.tokensPerRun, 1, 10)),
      buyersPerToken: Math.round(n(j.buyersPerToken, DEFAULT_AUTO.buyersPerToken, 1, 10)),
      maxAuto: Math.round(n(j.maxAuto, DEFAULT_AUTO.maxAuto, 1, 50)),
      everyMin: n(j.everyMin, DEFAULT_AUTO.everyMin, 5, 24 * 60),
      staleH: n(j.staleH, DEFAULT_AUTO.staleH, 1, 24 * 30),
    };
  } catch {
    return { ...DEFAULT_AUTO, chains: [...DEFAULT_AUTO.chains] };
  }
}

const tokenKey = (p: { chainId: string; address: string }) => `${p.chainId}:${p.address.toLowerCase()}`;

/** Hottest tokens worth scanning: enough liquidity, by 24 h volume, one pool per token, not scanned recently. */
export function pickTokens(pools: readonly TokenPair[], cfg: AutoScanCfg, recent: ReadonlySet<string>): TokenPair[] {
  const best = new Map<string, TokenPair>();
  for (const p of pools) {
    if (!p.pairAddress || !p.address || !(p.liquidityUsd >= cfg.minLiqUsd)) continue;
    const k = tokenKey(p);
    if (recent.has(k)) continue;
    const cur = best.get(k);
    if (!cur || p.liquidityUsd > cur.liquidityUsd) best.set(k, p);
  }
  return [...best.values()].sort((a, b) => (b.vol?.h24 ?? 0) - (a.vol?.h24 ?? 0)).slice(0, cfg.tokensPerRun);
}

/** Auto wallets to drop: quiet for staleH (no move since being added), then the quietest while `need` more would overflow maxAuto. */
export function staleAuto(wallets: readonly TrackedWallet[], state: (id: string) => WalletState, cfg: AutoScanCfg, now: number, need = 0): string[] {
  const auto = wallets.filter((w) => w.auto);
  const last = (w: TrackedWallet) => Math.max(w.addedAt, state(w.id).lastActivity ?? 0);
  const out = auto.filter((w) => now - last(w) > cfg.staleH * 3_600_000).map((w) => w.id);
  const keep = auto.filter((w) => !out.includes(w.id)).sort((a, b) => last(a) - last(b));
  let over = keep.length + need - cfg.maxAuto;
  for (const w of keep) {
    if (over <= 0) break;
    out.push(w.id);
    over--;
  }
  return out;
}

export interface AutoDeps {
  trending(chainId: string): Promise<TokenPair[]>;
  buyers(chainId: string, pool: string, minUsd: number): Promise<BuyerRow[]>;
  wallets(): readonly TrackedWallet[];
  state(id: string): WalletState;
  add(w: { address: string; chainId: string; label: string; source: 'buyer'; from: TrackedWallet['from']; auto: true }): string | undefined;
  remove(id: string): void;
  now(): number;
}

export interface AutoRun {
  at: number;
  tokens: string[];
  added: number;
  removed: number;
  errors: string[];
}

/** One auto-scan pass. `recent` (token key → time scanned) is updated so later runs move on to other tokens. */
export async function autoScanOnce(d: AutoDeps, cfg: AutoScanCfg, recent: Map<string, number>): Promise<AutoRun> {
  const now = d.now();
  const run: AutoRun = { at: now, tokens: [], added: 0, removed: 0, errors: [] };
  for (const [k, t] of recent) if (now - t > 6 * 3_600_000) recent.delete(k);
  // Quiet auto wallets go first (frees slots even when no token is found).
  for (const id of staleAuto(d.wallets(), d.state, cfg, now)) {
    d.remove(id);
    run.removed++;
  }
  const pools: TokenPair[] = [];
  for (const c of cfg.chains) {
    try {
      pools.push(...(await d.trending(c)));
    } catch (e) {
      run.errors.push(`${c} trending: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  for (const p of pickTokens(pools, cfg, new Set(recent.keys()))) {
    recent.set(tokenKey(p), now);
    run.tokens.push(p.symbol || p.address.slice(0, 6));
    let rows: BuyerRow[];
    try {
      rows = await d.buyers(p.chainId, p.pairAddress, cfg.minBuyUsd);
    } catch (e) {
      run.errors.push(`${p.symbol} buyers: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    const have = new Set(d.wallets().map((w) => `${w.chainId}:${w.address.toLowerCase()}`));
    const fresh = rows.filter((r) => !have.has(`${p.chainId}:${r.wallet.toLowerCase()}`)).slice(0, cfg.buyersPerToken);
    if (!fresh.length) continue;
    // Make room among auto wallets only (quietest first).
    for (const id of staleAuto(d.wallets(), d.state, cfg, now, fresh.length)) {
      d.remove(id);
      run.removed++;
    }
    for (const r of fresh) {
      const why = d.add({ address: r.wallet, chainId: p.chainId, label: `🤖 ${p.symbol} buyer`, source: 'buyer', from: { chainId: p.chainId, address: p.address, symbol: p.symbol }, auto: true });
      if (!why) run.added++;
      else if (/limit/i.test(why)) {
        run.errors.push(why);
        return run;
      }
    }
  }
  return run;
}
