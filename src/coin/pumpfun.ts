/**
 * Launchpad helpers for the Coin scanner: pump.fun-style bonding-curve maths (progress / completion market cap) and
 * launchpad / venue naming for tokens that Jupiter, GeckoTerminal or DexScreener report as still on a curve or migrated.
 * (The live pump.fun launch socket was removed: launchpad coins come from the other sources.)
 *
 * Bonding curve (pump.fun's standard curve, constant product, fees ignored): virtual reserves start at 30 SOL and
 * 1,073,000,000 tokens; 793,100,000 tokens are sold along the curve, then it completes and the token migrates
 * (today to PumpSwap; older tokens went to Raydium). The progress shown is an estimate.
 */
import type { TokenPair } from './parsers';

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
