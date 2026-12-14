/**
 * Launch forensics: was the launch fair, or sniped / bundled, and what is the developer doing?
 *
 * Sources (keyless, CORS, verified live):
 *  - GeckoTerminal /networks/{net}/pools/{pool}/trades: the pool's latest ≤ 300 trades of the last 24 h (newest
 *    first). The launch is covered only when the oldest trade is within 30 s of the pool's creation — for older or
 *    busy pools the report says so and the early-buyer numbers are not computed.
 *  - RugCheck /v1/tokens/{mint}/report (Solana): creator + creator balance, insider networks (wallet clusters linked by
 *    transfers / funding: their size and what they hold now), the number of insider wallets in its graph, the creator's
 *    other tokens and "rugged before" risks, the launchpad.
 *  - GoPlus token_security (EVM): creator address, creator balance and share of supply.
 * Everything is an estimate from public data: funding links between wallets are only visible through RugCheck's graph
 * (Solana); on EVM chains a bundle shows up as many wallets buying in the same block.
 * Pure analysis + one fetch function; nothing here trades or touches a wallet.
 */
import { getJson } from './api';
import { chainOf } from './chains';
import type { Part } from './scoring';
import type { TokenPair } from './parsers';

export interface Trade {
  block: number;
  ts: number;
  tx: string;
  from: string;
  kind: 'buy' | 'sell';
  /** Amount of the analysed token. */
  amount: number;
  usd: number;
}

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : undefined);
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

/** GeckoTerminal trades → trades of `token` (oldest first). */
export function parseTrades(raw: unknown, token: string): Trade[] {
  const data = obj(raw)?.data;
  const low = token.toLowerCase();
  const out: Trade[] = [];
  for (const d of Array.isArray(data) ? data : []) {
    const a = obj(obj(d)?.attributes);
    if (!a) continue;
    const ts = Date.parse(str(a.block_timestamp));
    if (!Number.isFinite(ts)) continue;
    const toTok = str(a.to_token_address).toLowerCase();
    const fromTok = str(a.from_token_address).toLowerCase();
    let kind: Trade['kind'];
    let amount: number;
    if (toTok === low) {
      kind = 'buy';
      amount = num(a.to_token_amount);
    } else if (fromTok === low) {
      kind = 'sell';
      amount = num(a.from_token_amount);
    } else {
      kind = str(a.kind) === 'sell' ? 'sell' : 'buy';
      amount = kind === 'buy' ? num(a.to_token_amount) : num(a.from_token_amount);
    }
    out.push({ block: num(a.block_number), ts, tx: str(a.tx_hash), from: str(a.tx_from_address), kind, amount, usd: num(a.volume_in_usd) });
  }
  return out.sort((x, y) => x.ts - y.ts || x.block - y.block);
}

export interface InsiderNet {
  id: string;
  wallets: number;
  /** Share of supply held now, percent. */
  holdPct: number;
  /** Share of what the network received that it no longer holds, percent. */
  soldPct: number;
  type: string;
}

export interface RugInsiders {
  creator?: string;
  creatorPct?: number;
  supply?: number;
  insiderWallets?: number;
  networks: InsiderNet[];
  insiderHoldPct?: number;
  creatorTokens?: number;
  ruggedBefore?: boolean;
  launchpad?: string;
  topInsiders?: number;
}

/** RugCheck full report → creator / insider facts (amounts are raw units, like token.supply). */
export function parseRugReport(raw: unknown): RugInsiders | undefined {
  const j = obj(raw);
  if (!j || (!j.token && !j.creator)) return undefined;
  const supply = num(obj(j.token)?.supply);
  const dec = num(obj(j.token)?.decimals);
  const pctRaw = (x: number) => (supply > 0 ? (x / supply) * 100 : undefined);
  const nets = (Array.isArray(j.insiderNetworks) ? j.insiderNetworks : []).map((n) => {
    const o = obj(n) ?? {};
    const got = num(o.tokenAmount);
    const hold = num(o.currentHolding);
    return { id: str(o.id) || 'network', wallets: num(o.activeAccounts) || num(o.size), holdPct: pctRaw(hold) ?? 0, soldPct: got > 0 ? Math.max(0, (1 - hold / got) * 100) : 0, type: str(o.type) || 'transfer' };
  });
  const risks = Array.isArray(j.risks) ? j.risks.map((r) => str(obj(r)?.name).toLowerCase()) : [];
  const out: RugInsiders = {
    creator: str(j.creator) || undefined,
    creatorPct: j.creatorBalance !== undefined ? pctRaw(num(j.creatorBalance)) : undefined,
    supply: supply > 0 ? supply / 10 ** dec : undefined,
    insiderWallets: j.graphInsidersDetected !== undefined ? num(j.graphInsidersDetected) : undefined,
    networks: nets.sort((a, b) => b.holdPct - a.holdPct),
    insiderHoldPct: nets.length ? nets.reduce((s, n) => s + n.holdPct, 0) : j.insiderNetworks === null || j.graphInsidersDetected !== undefined ? 0 : undefined,
    creatorTokens: Array.isArray(j.creatorTokens) ? j.creatorTokens.length : 0,
    ruggedBefore: risks.some((r) => r.includes('rugged')),
    launchpad: str(obj(j.launchpad)?.name) || undefined,
    topInsiders: Array.isArray(j.topHolders) ? j.topHolders.filter((h) => obj(h)?.insider === true).length : undefined,
  };
  return out;
}

export interface DevInfo {
  creator?: string;
  creatorPct?: number;
  supply?: number;
  source: string;
}

/** GoPlus EVM token_security → creator facts (creator_percent is a fraction of supply). */
export function parseGoPlusCreator(raw: unknown): DevInfo | undefined {
  const r = obj(Object.values(obj(obj(raw)?.result) ?? {})[0]);
  if (!r) return undefined;
  const pct = str(r.creator_percent);
  return { creator: str(r.creator_address) || undefined, creatorPct: pct !== '' ? num(pct) * 100 : undefined, supply: num(r.total_supply) || undefined, source: 'GoPlus' };
}

// ── Analysis ───────────────────────────────────────────────────────────────

export interface EarlyBuyer {
  wallet: string;
  bought: number;
  boughtPct?: number;
  sold: number;
  firstTs: number;
  firstBlock: number;
  buys: number;
}

export interface LaunchInput {
  trades: readonly Trade[];
  /** Pool creation (ms); 0 = unknown. */
  createdAt: number;
  /** Total supply in token units (for % of supply). */
  supply?: number;
  dev?: DevInfo;
  rug?: RugInsiders;
  /** Early window in minutes (default 5) and blocks / slots (default 3). */
  minutes?: number;
  blocks?: number;
  /** GeckoTerminal page cap: a full page means older trades were cut. */
  pageCap?: number;
  chainId?: string;
}

export interface LaunchReport {
  coverage: { trades: number; oldest?: number; newest?: number; reachesLaunch: boolean | undefined; gapMin?: number; note: string };
  window: { minutes: number; blocks: number };
  early?: {
    buys: number;
    wallets: number;
    boughtPct?: number;
    usd: number;
    firstBlocks: { buys: number; wallets: number; boughtPct?: number; usd: number };
    soldPct?: number;
    top: EarlyBuyer[];
  };
  bundles: Array<{ block: number; ts: number; wallets: number; buys: number; boughtPct?: number; usd: number }>;
  uniformSizes?: { n: number; cv: number };
  dev: { creator?: string; holdPct?: number; source?: string; sells: Trade[]; buys: Trade[]; soldUsd: number };
  insiders?: RugInsiders;
  score: number;
  verdict: 'fair' | 'mixed' | 'unfair' | 'unknown';
  confidence: 'high' | 'medium' | 'low';
  parts: Part[];
  notes: string[];
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));

export function analyzeLaunch(inp: LaunchInput): LaunchReport {
  const minutes = inp.minutes ?? 5;
  const nBlocks = inp.blocks ?? 3;
  const cap = inp.pageCap ?? 300;
  const t = [...inp.trades].sort((a, b) => a.ts - b.ts || a.block - b.block);
  const parts: Part[] = [];
  const notes: string[] = [];
  const add = (label: string, pts: number, why: string) => parts.push({ label, pts, why });
  const supply = inp.supply && inp.supply > 0 ? inp.supply : undefined;
  const pctOf = (x: number) => (supply ? (x / supply) * 100 : undefined);

  // Coverage: does the trade sample reach the launch?
  const oldest = t[0]?.ts;
  const newest = t.at(-1)?.ts;
  let reaches: boolean | undefined;
  let gapMin: number | undefined;
  let note: string;
  if (!t.length) {
    reaches = undefined;
    note = 'No trades returned for this pool (GeckoTerminal keeps the last 24 h).';
  } else if (!(inp.createdAt > 0)) {
    reaches = undefined;
    note = 'Pool creation time unknown: cannot tell whether the trades reach the launch.';
  } else {
    gapMin = (oldest! - inp.createdAt) / 60_000;
    // The sniper window is the first seconds: a sample that starts later than 30 s after creation misses it.
    reaches = gapMin <= 0.5;
    note = reaches
      ? `Trade history reaches the launch (first trade ${gapMin < 0.05 ? 'at' : `${r1(Math.max(0, gapMin))} min after`} pool creation; ${t.length} trades).`
      : `Trade history does not reach the launch: the oldest of the ${t.length} trades available${t.length >= cap ? ' (page limit)' : ''} is ${gapMin >= 1440 ? `${r1(gapMin / 1440)} days` : gapMin >= 60 ? `${r1(gapMin / 60)} h` : `${r1(gapMin)} min`} after pool creation. Early-buyer and bundle numbers need the launch trades.`;
  }

  // Dev activity (any trade in the sample).
  const dev = inp.rug?.creator ?? inp.dev?.creator;
  const devLow = dev?.toLowerCase();
  const devSells = devLow ? t.filter((x) => x.kind === 'sell' && x.from.toLowerCase() === devLow) : [];
  const devBuys = devLow ? t.filter((x) => x.kind === 'buy' && x.from.toLowerCase() === devLow) : [];
  const devHold = inp.rug?.creatorPct ?? inp.dev?.creatorPct;
  const devOut: LaunchReport['dev'] = { creator: dev, holdPct: devHold, source: inp.rug?.creator ? 'RugCheck' : inp.dev?.source, sells: devSells, buys: devBuys, soldUsd: devSells.reduce((s, x) => s + x.usd, 0) };

  let early: LaunchReport['early'];
  const bundles: LaunchReport['bundles'] = [];
  let uniform: LaunchReport['uniformSizes'];
  if (reaches) {
    const end = inp.createdAt + minutes * 60_000;
    const win = t.filter((x) => x.ts <= end);
    const buys = win.filter((x) => x.kind === 'buy');
    const firstBlock = t.reduce((m, x) => (x.block > 0 && x.block < m ? x.block : m), Infinity);
    const inFirst = (x: Trade) => Number.isFinite(firstBlock) && x.block > 0 && x.block < firstBlock + nBlocks;
    const fb = buys.filter(inFirst);
    const by = new Map<string, EarlyBuyer>();
    for (const b of buys) {
      const e = by.get(b.from) ?? { wallet: b.from, bought: 0, sold: 0, firstTs: b.ts, firstBlock: b.block, buys: 0 };
      e.bought += b.amount;
      e.buys++;
      by.set(b.from, e);
    }
    for (const s of t) if (s.kind === 'sell' && by.has(s.from)) by.get(s.from)!.sold += s.amount;
    const list = [...by.values()].map((e) => ({ ...e, boughtPct: pctOf(e.bought) })).sort((a, b) => b.bought - a.bought);
    const bought = buys.reduce((s, x) => s + x.amount, 0);
    const sold = list.reduce((s, e) => s + Math.min(e.sold, e.bought), 0);
    // Net acquired inside the window (bots that buy and sell again within it do not count twice).
    const soldIn = new Map<string, number>();
    for (const x of win) if (x.kind === 'sell') soldIn.set(x.from, (soldIn.get(x.from) ?? 0) + x.amount);
    const net = [...by.values()].reduce((s, e) => s + Math.max(0, e.bought - (soldIn.get(e.wallet) ?? 0)), 0);
    early = {
      buys: buys.length,
      wallets: by.size,
      boughtPct: pctOf(net),
      usd: buys.reduce((s, x) => s + x.usd, 0),
      firstBlocks: { buys: fb.length, wallets: new Set(fb.map((x) => x.from)).size, boughtPct: pctOf(fb.reduce((s, x) => s + x.amount, 0)), usd: fb.reduce((s, x) => s + x.usd, 0) },
      soldPct: bought > 0 ? (sold / bought) * 100 : undefined,
      top: list.slice(0, 12),
    };
    // Bundles: ≥ 3 distinct wallets buying in the same block / slot inside the early window.
    const blocks = new Map<number, Trade[]>();
    for (const b of buys) if (b.block > 0) blocks.set(b.block, [...(blocks.get(b.block) ?? []), b]);
    for (const [block, list2] of blocks) {
      const wallets = new Set(list2.map((x) => x.from)).size;
      if (wallets >= 3) bundles.push({ block, ts: list2[0].ts, wallets, buys: list2.length, boughtPct: pctOf(list2.reduce((s, x) => s + x.amount, 0)), usd: list2.reduce((s, x) => s + x.usd, 0) });
    }
    bundles.sort((a, b) => a.block - b.block);
    // Near-identical buy sizes from different wallets (scripted buys).
    const sizes = [...by.values()].filter((e) => e.buys >= 1).map((e) => e.bought);
    if (sizes.length >= 4) {
      const top = [...sizes].sort((a, b) => b - a).slice(0, 10);
      const m = top.reduce((s, x) => s + x, 0) / top.length;
      const sd = Math.sqrt(top.reduce((s, x) => s + (x - m) ** 2, 0) / top.length);
      uniform = { n: top.length, cv: m > 0 ? sd / m : 0 };
    }

    // Score parts.
    const fbp = early.firstBlocks.boughtPct;
    if (fbp !== undefined) {
      if (fbp > 10) add('Sniped first blocks', -25, `${r1(fbp)}% of supply bought in the first ${nBlocks} blocks / slots by ${early.firstBlocks.wallets} wallet(s).`);
      else if (fbp > 5) add('Heavy first-block buying', -12, `${r1(fbp)}% of supply bought in the first ${nBlocks} blocks / slots.`);
      else add('First blocks', 0, `${r1(fbp)}% of supply bought in the first ${nBlocks} blocks / slots.`);
    } else if (early.firstBlocks.buys) add('First blocks', 0, `${early.firstBlocks.buys} buys in the first ${nBlocks} blocks (supply unknown: no % of supply).`);
    const ep = early.boughtPct;
    if (ep !== undefined) {
      if (ep > 30) add('Early window concentrated', -20, `${r1(ep)}% of supply net-acquired in the first ${minutes} min.`);
      else if (ep > 15) add('Early window buying', -10, `${r1(ep)}% of supply net-acquired in the first ${minutes} min.`);
    }
    if (bundles.length) add('Same-block bundles', -clamp(bundles.length * 10, 0, 25), `${bundles.length} block(s) / slot(s) where ≥ 3 different wallets bought together (bundle pattern).`);
    if (uniform && uniform.cv < 0.12) add('Identical buy sizes', -10, `The ${uniform.n} largest early buyers bought near-identical amounts (spread ${r1(uniform.cv * 100)}%): scripted buys.`);
    const top5 = early.top.slice(0, 5).reduce((s, e) => s + (e.boughtPct ?? 0), 0);
    if (top5 > 20) add('Few early whales', -10, `The 5 largest early buyers took ${r1(top5)}% of supply.`);
    if (early.wallets >= 30 && (fbp ?? 0) < 5) add('Broad early demand', +5, `${early.wallets} different wallets bought in the first ${minutes} min.`);
    if (early.soldPct !== undefined && early.soldPct > 50) add('Early buyers dumped', -8, `Early buyers already sold ~${r1(early.soldPct)}% of what they bought (in the sample).`);
  } else if (reaches === false) {
    notes.push('Score without the launch trades: based on the developer and insider data only.');
  }

  // Developer.
  if (devHold !== undefined) {
    if (devHold > 10) add('Dev holds a lot', -15, `The creator wallet holds ${r1(devHold)}% of supply.`);
    else if (devHold > 5) add('Dev holding', -8, `The creator wallet holds ${r1(devHold)}% of supply.`);
    else add('Dev holding', 0, `The creator wallet holds ${r1(devHold)}% of supply.`);
  } else notes.push('Creator holding unknown (no provider reported it).');
  if (devSells.length) add('Dev sold', -10, `The creator sold ${devSells.length} time(s) in the sample (~$${Math.round(devOut.soldUsd).toLocaleString('en-US')}).`);
  if (devBuys.length && reaches) add('Dev bought at launch', -5, `The creator bought ${devBuys.length} time(s) itself.`);

  // RugCheck insider graph (Solana).
  const ins = inp.rug;
  if (ins) {
    if (ins.insiderHoldPct !== undefined) {
      if (ins.insiderHoldPct > 20) add('Insider networks hold a lot', -20, `Linked wallet networks hold ${r1(ins.insiderHoldPct)}% of supply (RugCheck graph).`);
      else if (ins.insiderHoldPct > 10) add('Insider networks', -10, `Linked wallet networks hold ${r1(ins.insiderHoldPct)}% of supply (RugCheck graph).`);
      else if (ins.networks.length) add('Insider networks', 0, `Linked wallet networks hold ${r1(ins.insiderHoldPct)}% of supply.`);
    }
    if ((ins.insiderWallets ?? 0) > 100) add('Many insider wallets', -5, `${ins.insiderWallets} wallets flagged in RugCheck's insider graph.`);
    if (ins.ruggedBefore) add('Creator rugged before', -20, 'RugCheck: the creator has a history of rugged tokens.');
    if ((ins.creatorTokens ?? 0) >= 10) add('Serial deployer', -10, `The creator launched ${ins.creatorTokens} other tokens.`);
  }

  const score = clamp(Math.round(100 + parts.reduce((s, p) => s + p.pts, 0)), 0, 100);
  const anyData = reaches || devHold !== undefined || !!ins;
  const verdict: LaunchReport['verdict'] = !anyData ? 'unknown' : score >= 70 ? 'fair' : score >= 45 ? 'mixed' : 'unfair';
  const confidence: LaunchReport['confidence'] = reaches && (ins || devHold !== undefined) ? 'high' : reaches || ins ? 'medium' : 'low';
  if (inp.chainId && inp.chainId !== 'solana') notes.push('Wallet funding links are not visible keylessly on EVM chains: a bundle shows only as many wallets buying in the same block.');
  if (!supply) notes.push('Supply unknown: shares of supply cannot be computed.');
  return { coverage: { trades: t.length, oldest, newest, reachesLaunch: reaches, gapMin, note }, window: { minutes, blocks: nBlocks }, early, bundles, uniformSizes: uniform, dev: devOut, insiders: ins, score, verdict, confidence, parts, notes };
}

// ── Fetch ──────────────────────────────────────────────────────────────────

const GT = 'https://api.geckoterminal.com/api/v2';
const MIN = 60_000;

/** Fetches trades + RugCheck (Solana) / GoPlus (EVM) and analyses the launch of `pair`. */
export async function launchCheck(pair: Pick<TokenPair, 'chainId' | 'address' | 'pairAddress' | 'createdAt' | 'fdv' | 'priceUsd'>, opt: { minutes?: number; blocks?: number } = {}): Promise<LaunchReport & { errors: Record<string, string> }> {
  const c = chainOf(pair.chainId);
  const errors: Record<string, string> = {};
  const err = (k: string) => (e: unknown) => {
    errors[k] = e instanceof Error ? e.message : String(e);
    return undefined;
  };
  const tradesP = c.gt
    ? getJson(`${GT}/networks/${c.gt}/pools/${encodeURIComponent(pair.pairAddress)}/trades`, 2 * MIN).then((r) => parseTrades(r, pair.address), err('GeckoTerminal'))
    : Promise.resolve(undefined);
  if (!c.gt) errors.GeckoTerminal = `${c.label} is not on GeckoTerminal`;
  const rugP = pair.chainId === 'solana' ? getJson(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(pair.address)}/report`, 5 * MIN, { allow4xx: true }).then(parseRugReport, err('RugCheck')) : Promise.resolve(undefined);
  const devP =
    c.goplus && c.goplus !== 'solana'
      ? getJson(`https://api.gopluslabs.io/api/v1/token_security/${c.goplus}?contract_addresses=${encodeURIComponent(pair.address)}`, 5 * MIN).then(parseGoPlusCreator, err('GoPlus'))
      : Promise.resolve(undefined);
  const [trades, rug, dev] = await Promise.all([tradesP, rugP, devP]);
  const supply = rug?.supply ?? dev?.supply ?? (pair.fdv > 0 && pair.priceUsd > 0 ? pair.fdv / pair.priceUsd : undefined);
  const rep = analyzeLaunch({ trades: trades ?? [], createdAt: pair.createdAt, supply, dev, rug, minutes: opt.minutes, blocks: opt.blocks, chainId: pair.chainId });
  if (!rug?.supply && !dev?.supply && supply) rep.notes.push('Supply estimated as FDV ÷ price (DexScreener).');
  return { ...rep, errors };
}
