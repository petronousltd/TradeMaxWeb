/**
 * 3X HUNTER: ranks scanner coins for an early 3×+ setup by combining what a single snapshot cannot show.
 *
 *  - Static setup: pumpModel.pumpScore (cap size, turnover, buy pressure, acceleration, fragility), scaled to 55.
 *  - Velocity: snapshots of each coin across rescans (market cap, liquidity, 1 h buys) → growth per hour. A coin whose
 *    cap, liquidity and buyer count all climb between scans is being bought for real; liquidity falling fast is a pull.
 *  - Breadth: how many independent discovery lists (DexScreener boosts, GeckoTerminal trending, Jupiter, CoinGecko …)
 *    found it.
 *  - Live flow: the early-pump radar score and smart-money wallets buying (when the caller has them).
 *  - Lateness: a coin already up 3×+ in a day is not "early" any more.
 *  - Safety: a hard gate blocks; no safety scan caps the score (unknown is not safe).
 *
 * Pure (tested). A ranking screen, not a forecast: most fast starts fade, and nothing here can see a rug coming.
 */
import type { Candle, Security, TokenPair } from './parsers';
import { pumpScore } from './pumpModel';

export interface Snap {
  t: number;
  mcap: number;
  liq: number;
  buysH1: number;
  sellsH1: number;
  price: number;
}

/** Snapshots closer than this are merged (a rescan seconds later says nothing new). */
export const SNAP_MIN_GAP_MS = 2 * 60_000;
const SNAP_KEEP = 30;
const SNAP_MAX_AGE_MS = 6 * 3_600_000;
const TAPE_MAX_TOKENS = 800;

/** Per-token snapshot history, in memory (rebuilt as the scanner rescans). */
export class HuntTape {
  private m = new Map<string, Snap[]>();
  note(key: string, p: Pick<TokenPair, 'mcap' | 'fdv' | 'liquidityUsd' | 'buys' | 'sells' | 'priceUsd'>, now = Date.now()): void {
    const s: Snap = { t: now, mcap: p.mcap || p.fdv || 0, liq: p.liquidityUsd || 0, buysH1: p.buys.h1, sellsH1: p.sells.h1, price: p.priceUsd };
    if (!(s.price > 0)) return;
    const l = this.m.get(key) ?? [];
    const last = l[l.length - 1];
    if (last && now - last.t < SNAP_MIN_GAP_MS) l[l.length - 1] = { ...s, t: last.t };
    else l.push(s);
    while (l.length > SNAP_KEEP || (l.length > 1 && now - l[0].t > SNAP_MAX_AGE_MS)) l.shift();
    this.m.delete(key);
    this.m.set(key, l);
    if (this.m.size > TAPE_MAX_TOKENS) this.m.delete(this.m.keys().next().value as string);
  }
  get(key: string): readonly Snap[] {
    return this.m.get(key) ?? [];
  }
  clear(): void {
    this.m.clear();
  }
}

export interface Velocity {
  /** Hours between the first and last snapshot. */
  hours: number;
  /** Market cap now / then. */
  mcapX: number;
  liqChgPct: number;
  buysChgPct: number;
  n: number;
}

/** Growth across the snapshots (undefined until two snapshots ≥ 10 minutes apart exist). */
export function velocity(snaps: readonly Snap[]): Velocity | undefined {
  if (snaps.length < 2) return undefined;
  const a = snaps[0];
  const b = snaps[snaps.length - 1];
  const hours = (b.t - a.t) / 3_600_000;
  if (hours < 1 / 6) return undefined;
  const ratio = (x: number, y: number) => (y > 0 && x > 0 ? x / y : 1);
  const pct = (x: number, y: number) => (y > 0 ? (x / y - 1) * 100 : 0);
  return { hours, mcapX: a.mcap > 0 ? ratio(b.mcap, a.mcap) : ratio(b.price, a.price), liqChgPct: pct(b.liq, a.liq), buysChgPct: pct(b.buysH1, a.buysH1), n: snaps.length };
}

export interface HuntInput {
  pair: TokenPair;
  snaps?: readonly Snap[];
  candles?: readonly Candle[];
  sec?: Security;
  /** Safety result: verdict + hard gates (scoring.safetyScore). Missing = not scanned yet. */
  safety?: { verdict: string; gates: readonly string[] };
  /** Early-pump radar score 0–100. */
  radar?: number;
  /** Smart-money wallets seen buying. */
  smartWallets?: number;
  now?: number;
}

export type HuntTier = '3x-watch' | 'building' | 'cold' | 'blocked';
export interface HuntPart {
  label: string;
  pts: number;
  why: string;
}
export interface HuntScore {
  score: number;
  tier: HuntTier;
  parts: HuntPart[];
  /** Red flags shown next to the score. */
  flags: string[];
  velocity?: Velocity;
}

export const HUNT_WATCH = 70;
export const HUNT_BUILDING = 55;
export const HUNT_TIER_TEXT: Record<HuntTier, string> = { '3x-watch': '3X watch', building: 'Building', cold: 'Cold', blocked: 'Blocked' };

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const r1 = (x: number) => Math.round(x * 10) / 10;

export function huntScore(i: HuntInput): HuntScore {
  const p = i.pair;
  const now = i.now ?? Date.now();
  const parts: HuntPart[] = [];
  const flags: string[] = [];
  const add = (label: string, pts: number, why: string) => {
    if (pts) parts.push({ label, pts: r1(pts), why });
  };

  const ps = pumpScore(p, i.candles ?? [], i.sec, i.safety?.gates ?? [], now);
  add('Setup (pump score)', (ps.score / 100) * 55, `Pump score ${ps.score}/100 (${ps.band}): cap size, turnover, buy pressure, acceleration, fragility.`);

  // Velocity across rescans.
  const v = i.snaps ? velocity(i.snaps) : undefined;
  let pulled = false;
  if (v) {
    const perH = Math.log(Math.max(v.mcapX, 1e-6)) / Math.max(v.hours, 0.25);
    if (perH > 0) add('Cap climbing', clamp(perH * 25, 0, 12), `Market cap ×${r1(v.mcapX)} over ${r1(v.hours)} h of rescans.`);
    else if (v.mcapX < 0.75) add('Cap falling', -8, `Market cap ×${r1(v.mcapX)} over ${r1(v.hours)} h.`);
    if (v.liqChgPct <= -30) {
      pulled = true;
      flags.push(`Liquidity −${Math.round(-v.liqChgPct)}% since first seen`);
      add('Liquidity pulled', -30, `Pool liquidity fell ${Math.round(-v.liqChgPct)}% in ${r1(v.hours)} h: a rug or a large exit.`);
    } else if (v.liqChgPct >= 10) add('Liquidity growing', 4, `Liquidity +${Math.round(v.liqChgPct)}% (buyers are adding depth, not just volume).`);
    if (v.buysChgPct >= 25) add('More buyers', 4, `1 h buy count +${Math.round(v.buysChgPct)}% between scans.`);
  }

  // Breadth: independent lists that found it.
  const nOrig = new Set(p.origins ?? []).size;
  if (nOrig >= 3) add('Many sources', 8, `Found by ${nOrig} independent lists: ${(p.origins ?? []).slice(0, 4).join(', ')}.`);
  else if (nOrig === 2) add('Two sources', 4, `Found by ${(p.origins ?? []).join(' and ')}.`);

  if (i.radar !== undefined && i.radar >= 40) add('Radar flow', clamp(i.radar / 10, 0, 10), `Early-pump radar ${Math.round(i.radar)}/100 (live swap flow accelerating).`);
  if (i.smartWallets) add('Smart money', clamp(i.smartWallets * 3.5, 0, 7), `${i.smartWallets} tracked profitable wallet${i.smartWallets > 1 ? 's' : ''} bought it.`);

  // Lateness: early means before the move, not after it.
  const h24 = p.chg.h24;
  const h6 = p.chg.h6;
  if (h24 >= 200) {
    flags.push(`Already +${Math.round(h24)}% in 24 h`);
    add('Already ran', h24 >= 500 ? -20 : -12, `Up ${Math.round(h24)}% in a day: a 3× from here needs a second leg.`);
  } else if (h6 >= 150) {
    flags.push(`+${Math.round(h6)}% in 6 h`);
    add('Extended', -8, `Up ${Math.round(h6)}% in 6 h.`);
  }
  if (p.liquidityUsd > 0 && p.liquidityUsd < 5_000) flags.push('Thin liquidity');
  const s1 = p.sells.h1;
  const b1 = p.buys.h1;
  if (b1 + s1 >= 30 && s1 > b1 * 1.5) {
    flags.push('Sellers dominate (1 h)');
    add('Sell-heavy', -6, `${s1} sells vs ${b1} buys in the last hour.`);
  }

  let score = clamp(Math.round(parts.reduce((s, x) => s + x.pts, 0)), 0, 100);
  let tier: HuntTier;
  const gates = i.safety?.gates ?? [];
  if (gates.length || ps.blocks.length || i.safety?.verdict === 'danger') {
    score = Math.min(score, 10);
    tier = 'blocked';
    flags.unshift(gates[0] ?? ps.blocks[0] ?? 'Safety: danger');
  } else {
    if (!i.safety || i.safety.verdict === 'unknown') {
      if (score > 60) parts.push({ label: 'No safety scan yet', pts: 60 - score, why: 'Capped at 60 until a safety scan answers (unknown is not safe).' });
      score = Math.min(score, 60);
    }
    if (pulled) score = Math.min(score, 20);
    tier = score >= HUNT_WATCH ? '3x-watch' : score >= HUNT_BUILDING ? 'building' : 'cold';
  }
  parts.sort((a, b) => Math.abs(b.pts) - Math.abs(a.pts));
  return { score, tier, parts, flags, ...(v ? { velocity: v } : {}) };
}

/** One-line tooltip: tier, top reasons, flags. */
export function huntText(h: HuntScore): string {
  const top = h.parts
    .filter((x) => x.pts > 0)
    .slice(0, 4)
    .map((x) => `${x.label} +${x.pts}`)
    .join(' · ');
  return `${HUNT_TIER_TEXT[h.tier]} ${h.score}/100${top ? ` — ${top}` : ''}${h.flags.length ? ` · ⚠ ${h.flags.join('; ')}` : ''}. A ranking screen, not a forecast.`;
}
