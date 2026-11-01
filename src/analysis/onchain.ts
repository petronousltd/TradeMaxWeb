/**
 * Free BTC network metrics from the public mempool.space REST API (no key, CORS `*`, verified 2026-10-29):
 *
 *   GET /api/v1/fees/recommended        → {fastestFee, halfHourFee, hourFee, economyFee, minimumFee}   (sat/vB)
 *   GET /api/mempool                    → {count, vsize, total_fee, fee_histogram}
 *   GET /api/v1/mining/hashrate/3d      → {hashrates:[{timestamp s, avgHashrate H/s}], currentHashrate, currentDifficulty, …}
 *   GET /api/v1/difficulty-adjustment   → {progressPercent, difficultyChange, estimatedRetargetDate ms, remainingBlocks, remainingTime ms, timeAvg ms, …}
 *   GET /api/blocks/tip/height          → plain-text integer
 *   GET /api/v1/prices                  → {time s, USD, EUR, …}
 *   GET /api/mempool/recent             → last 10 txs entering the mempool [{txid, fee, vsize, value sat}]
 *
 * IMPORTANT — what this is NOT: true exchange inflow/outflow, exchange reserves, whale-wallet labels, SOPR,
 * MVRV etc. need address clustering/attribution and are paid products (Glassnode, CryptoQuant, …). None of
 * that is included here. The "large transactions" list is only a heuristic over the 10 most recent mempool
 * transactions (unlabelled, sender/receiver unknown) — a curiosity, not exchange-flow data.
 */

export const MEMPOOL_BASE = 'https://mempool.space/api';
const SAT = 1e8;

export interface RecommendedFees {
  fastest: number;
  halfHour: number;
  hour: number;
  economy: number;
  minimum: number;
}

export interface MempoolStats {
  count: number;
  vsize: number;
  totalFeeBtc: number;
  /** vsize / 1,000,000 vB (≈ one block's capacity). */
  blocksToClear: number;
}

export interface HashrateStats {
  /** EH/s (1e18 H/s). */
  currentEhs: number;
  currentDifficulty: number;
  series: Array<{ t: number; ehs: number }>;
  /** % change of the daily average, first → last point of the series (undefined with < 2 points). */
  changePct?: number;
}

export interface DifficultyAdjustment {
  progressPct: number;
  /** Estimated change at the next retarget, %. */
  estChangePct: number;
  previousChangePct: number;
  estimatedRetargetMs: number;
  remainingBlocks: number;
  remainingTimeMs: number;
  nextRetargetHeight: number;
  /** Average block interval this epoch, seconds. */
  avgBlockSec: number;
}

export interface RecentTx {
  txid: string;
  valueBtc: number;
  feeSat: number;
  vsize: number;
  /** sat/vB */
  feeRate: number;
}

export interface OnchainSnapshot {
  at: number;
  fees?: RecommendedFees;
  mempool?: MempoolStats;
  hashrate?: HashrateStats;
  difficulty?: DifficultyAdjustment;
  height?: number;
  priceUsd?: number;
  /** Recent mempool txs with value ≥ the large threshold, largest first. */
  largeTxs?: RecentTx[];
  /** Per-endpoint failures; the snapshot is still usable for the others. */
  errors: string[];
}

const obj = (x: unknown, what: string): Record<string, unknown> => {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error(`${what}: expected object`);
  return x as Record<string, unknown>;
};
const num = (o: Record<string, unknown>, k: string, what: string): number => {
  const v = o[k];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what}: missing number "${k}"`);
  return v;
};

export function parseFees(x: unknown): RecommendedFees {
  const o = obj(x, 'fees');
  return {
    fastest: num(o, 'fastestFee', 'fees'),
    halfHour: num(o, 'halfHourFee', 'fees'),
    hour: num(o, 'hourFee', 'fees'),
    economy: num(o, 'economyFee', 'fees'),
    minimum: num(o, 'minimumFee', 'fees'),
  };
}

export function parseMempool(x: unknown): MempoolStats {
  const o = obj(x, 'mempool');
  const vsize = num(o, 'vsize', 'mempool');
  return { count: num(o, 'count', 'mempool'), vsize, totalFeeBtc: num(o, 'total_fee', 'mempool') / SAT, blocksToClear: vsize / 1_000_000 };
}

export function parseHashrate(x: unknown): HashrateStats {
  const o = obj(x, 'hashrate');
  const arr = Array.isArray(o.hashrates) ? o.hashrates : [];
  const series = arr
    .map((h) => (h && typeof h === 'object' ? (h as Record<string, unknown>) : {}))
    .filter((h) => typeof h.timestamp === 'number' && typeof h.avgHashrate === 'number')
    .map((h) => ({ t: (h.timestamp as number) * 1000, ehs: (h.avgHashrate as number) / 1e18 }));
  const first = series[0]?.ehs;
  const last = series[series.length - 1]?.ehs;
  return {
    currentEhs: num(o, 'currentHashrate', 'hashrate') / 1e18,
    currentDifficulty: num(o, 'currentDifficulty', 'hashrate'),
    series,
    changePct: series.length >= 2 && first ? (last / first - 1) * 100 : undefined,
  };
}

export function parseDifficulty(x: unknown): DifficultyAdjustment {
  const o = obj(x, 'difficulty');
  const w = 'difficulty';
  return {
    progressPct: num(o, 'progressPercent', w),
    estChangePct: num(o, 'difficultyChange', w),
    previousChangePct: num(o, 'previousRetarget', w),
    estimatedRetargetMs: num(o, 'estimatedRetargetDate', w),
    remainingBlocks: num(o, 'remainingBlocks', w),
    remainingTimeMs: num(o, 'remainingTime', w),
    nextRetargetHeight: num(o, 'nextRetargetHeight', w),
    avgBlockSec: num(o, 'timeAvg', w) / 1000,
  };
}

/** Tip height endpoint returns plain text ("973735"). */
export function parseHeight(text: string): number {
  const n = Number(String(text).trim());
  if (!Number.isInteger(n) || n <= 0) throw new Error('height: not a positive integer');
  return n;
}

export function parsePriceUsd(x: unknown): number {
  return num(obj(x, 'prices'), 'USD', 'prices');
}

export function parseRecentTxs(x: unknown): RecentTx[] {
  if (!Array.isArray(x)) throw new Error('recent: expected array');
  return x
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .filter((r) => typeof r.txid === 'string' && typeof r.value === 'number' && typeof r.fee === 'number' && typeof r.vsize === 'number')
    .map((r) => {
      const vsize = r.vsize as number;
      return { txid: r.txid as string, valueBtc: (r.value as number) / SAT, feeSat: r.fee as number, vsize, feeRate: vsize > 0 ? (r.fee as number) / vsize : 0 };
    });
}

/** Heuristic: txs moving ≥ minBtc, largest first. */
export function largeTxs(txs: RecentTx[], minBtc = 1): RecentTx[] {
  return txs.filter((t) => t.valueBtc >= minBtc).sort((a, b) => b.valueBtc - a.valueBtc);
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface FetchOnchainOptions {
  fetchFn?: FetchLike;
  base?: string;
  /** Threshold for the large-tx heuristic (BTC). */
  largeTxBtc?: number;
  signal?: AbortSignal;
  now?: () => number;
}

/** Fetches every metric in parallel; each endpoint fails independently into `errors`. Never throws. */
export async function fetchOnchain(opts: FetchOnchainOptions = {}): Promise<OnchainSnapshot> {
  const f: FetchLike = opts.fetchFn ?? ((u, i) => fetch(u, i));
  const base = opts.base ?? MEMPOOL_BASE;
  const get = async (path: string): Promise<Awaited<ReturnType<FetchLike>>> => {
    const r = await f(`${base}${path}`, { signal: opts.signal });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return r;
  };
  const json = (path: string) => get(path).then((r) => r.json());
  const snap: OnchainSnapshot = { at: (opts.now ?? Date.now)(), errors: [] };
  const tasks: Array<[string, Promise<void>]> = [
    ['fees', json('/v1/fees/recommended').then((x) => void (snap.fees = parseFees(x)))],
    ['mempool', json('/mempool').then((x) => void (snap.mempool = parseMempool(x)))],
    ['hashrate', json('/v1/mining/hashrate/3d').then((x) => void (snap.hashrate = parseHashrate(x)))],
    ['difficulty', json('/v1/difficulty-adjustment').then((x) => void (snap.difficulty = parseDifficulty(x)))],
    ['height', get('/blocks/tip/height').then((r) => r.text()).then((x) => void (snap.height = parseHeight(x)))],
    ['price', json('/v1/prices').then((x) => void (snap.priceUsd = parsePriceUsd(x)))],
    ['recent', json('/mempool/recent').then((x) => void (snap.largeTxs = largeTxs(parseRecentTxs(x), opts.largeTxBtc ?? 1)))],
  ];
  const res = await Promise.allSettled(tasks.map((t) => t[1]));
  res.forEach((r, i) => {
    if (r.status === 'rejected') snap.errors.push(`${tasks[i][0]}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
  });
  return snap;
}
