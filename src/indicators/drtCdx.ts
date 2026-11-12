/**
 * DRT Predictor × CDX — where the two models agree on direction (the "DRT × CDX scan").
 * Pure: it reads a DRT Predictor result (src/indicators/drtPredictor.ts) and a CDX result / scan status
 * (src/indicators/cdx.ts) computed on the same closed bars, and says whether they point the same way and how strongly.
 *
 *  DRT read (newest first):
 *   - program: an open DRT program, or one from the fresh window that was not stopped out → its direction;
 *   - ob: price in the extreme premium at a bearish OB (−1) / extreme discount at a bullish OB (+1) that has not failed;
 *   - zone: premium half of the dealing range → −1 (sell high), discount half → +1 (buy low), outside the range → none.
 *  CDX read:
 *   - signal: a CDX LONG / SHORT signal (or entry, in OTE / Confluence mode) in the fresh window;
 *   - trade: the open CDX trade;  ote: a pending OTE limit within 1 ATR of price;  trend: the engine direction.
 *  Agreement (same direction only):
 *   ★★★ both firing — DRT program / OB and a CDX signal / trade / OTE near price;
 *   ★★  setup + bias — one side firing, the other agreeing by zone / trend;
 *   ★   bias only — DRT zone and CDX trend agree, nothing firing.
 *  Plan: CDX's entry and stop when it has one (open trade, OTE limit), else the DRT program's; targets = the DRT
 *  grades and the range extreme beyond the entry in the trade's direction.
 *  Performance: the CDX trades whose entry bar had the DRT Predictor agreeing (DRT read on the bars up to that entry
 *  only — no look-ahead), scored with CDX's own rules (R = best move ÷ risk, win = best R ≥ Target R), next to all
 *  CDX trades for comparison.
 * Nothing is traded; both models are unproven on their own (see their notes) — this lists where they line up.
 */
import { CdxBar, CdxResult, cdxStats, CdxStatus, CdxTrade } from './cdx';
import { DrtLevels, PredOB, PredParams, PredResult, PredSignal, PredZone, runDrtPredictor } from './drtPredictor';

export type Dir = 1 | -1 | 0;

export interface DrtRead {
  dir: Dir;
  kind: 'program' | 'ob' | 'zone' | 'none';
  signal?: PredSignal;
  /** Program: bars since its entry. */
  barsAgo?: number;
  ob?: PredOB;
  zone?: PredZone;
  /** % of the dealing range from its low. */
  pct?: number;
  levels?: DrtLevels;
  /** OB with an FVG's CE inside (★). */
  star: boolean;
  /** A 9 AM turn or a 9 AM program in this direction. */
  nine: boolean;
}

export interface CdxRead {
  dir: Dir;
  kind: 'signal' | 'trade' | 'ote' | 'trend';
  st: CdxStatus;
}

export interface DrtCdxAgreement {
  /** The agreed direction; 0 = they disagree or one side has no direction. */
  dir: Dir;
  /** 3 both firing · 2 setup + bias · 1 bias only · 0 no agreement. */
  tier: 0 | 1 | 2 | 3;
  drt: DrtRead;
  cdx: CdxRead;
  plan?: { entry: number; stop?: number; from: 'CDX trade' | 'CDX OTE' | 'DRT program' | 'price'; targets: Array<{ name: string; p: number }> };
  /** Sort key: lower = stronger / fresher. */
  rank: number;
}

/** The DRT Predictor's direction at the last bar (`n` = bar count, `recent` = fresh window in bars). */
export function readDrt(res: PredResult, n: number, recent: number): DrtRead {
  const L = n - 1;
  const z = res.zone?.zone;
  const base = { zone: z, pct: res.zone?.pct, levels: res.levels };
  const nineDir: Dir = res.nineTurn ? (res.nineTurn.kind === 'high' ? -1 : 1) : 0;
  const open = res.signals.find((s) => s.how === 'open');
  const last = res.signals[res.signals.length - 1];
  const prog = open ?? (last && L - last.i <= recent && last.how !== 'stop' ? last : undefined);
  if (prog) return { ...base, dir: prog.dir, kind: 'program', signal: prog, barsAgo: L - prog.i, star: false, nine: prog.at9 || nineDir === prog.dir };
  const ob = res.obs.find((o) => o.status !== 'failed' && ((o.kind === 'bear' && z === 'extreme premium') || (o.kind === 'bull' && z === 'extreme discount')));
  if (ob) {
    const d: Dir = ob.kind === 'bull' ? 1 : -1;
    return { ...base, dir: d, kind: 'ob', ob, star: ob.star, nine: nineDir === d };
  }
  const d: Dir = z === 'discount' || z === 'extreme discount' ? 1 : z === 'premium' || z === 'extreme premium' ? -1 : 0;
  return { ...base, dir: d, kind: d ? 'zone' : 'none', star: false, nine: d !== 0 && nineDir === d };
}

/** CDX's direction at the last bar: fresh signal, open trade, OTE limit near price, else the engine trend. */
export function readCdx(st: CdxStatus, recent: number): CdxRead {
  if (st.last && st.last.barsAgo <= recent) return { dir: st.last.dir, kind: 'signal', st };
  if (st.open) return { dir: st.open.dir, kind: 'trade', st };
  if (st.ote && st.ote.distAtr <= 1) return { dir: st.ote.dir, kind: 'ote', st };
  return { dir: st.trend, kind: 'trend', st };
}

/** Do the two reads agree, how strongly, and the combined plan. `price` = last price (plan reference without an entry). */
export function drtCdxAgree(drt: DrtRead, cdx: CdxRead, price?: number): DrtCdxAgreement {
  const dir: Dir = drt.dir !== 0 && drt.dir === cdx.dir ? drt.dir : 0;
  const drtFiring = drt.kind === 'program' || drt.kind === 'ob';
  const cdxFiring = cdx.kind !== 'trend';
  const tier: DrtCdxAgreement['tier'] = dir === 0 ? 0 : drtFiring && cdxFiring ? 3 : drtFiring || cdxFiring ? 2 : 1;
  const out: DrtCdxAgreement = { dir, tier, drt, cdx, rank: 1e9 };
  if (dir === 0) return out;

  // Entry / stop: CDX first (it has the live trade or the limit), else the DRT program, else the price.
  const st = cdx.st;
  let plan: DrtCdxAgreement['plan'];
  if (st.open && st.open.dir === dir) plan = { entry: st.open.entry, stop: st.open.stop, from: 'CDX trade', targets: [] };
  else if (st.ote && st.ote.dir === dir && cdx.kind !== 'trend') plan = { entry: st.ote.level, stop: st.ote.stop, from: 'CDX OTE', targets: [] };
  else if (drt.signal && drt.signal.dir === dir) plan = { entry: drt.signal.entry, stop: drt.signal.stop, from: 'DRT program', targets: [] };
  else if (price !== undefined && Number.isFinite(price)) plan = { entry: price, from: 'price', targets: [] };
  if (plan && drt.levels) {
    const lv = drt.levels;
    const grades: Array<{ name: string; p: number }> =
      dir === 1
        ? [{ name: '50 DRT', p: lv.l50 }, { name: '75 DRT', p: lv.l75 }, { name: 'range high', p: lv.hi }]
        : [{ name: '50 DRT', p: lv.l50 }, { name: '25 DRT', p: lv.l25 }, { name: 'range low', p: lv.lo }];
    const ref = plan.entry;
    plan.targets = grades.filter((g) => (g.p - ref) * dir > 0);
  }
  out.plan = plan;

  // Freshness: bars since the newest firing event on either side.
  const fresh = Math.min(
    cdx.kind === 'signal' ? st.last!.barsAgo : cdx.kind === 'trade' ? st.open!.barsIn : cdx.kind === 'ote' ? 0 : 999,
    drt.kind === 'program' ? (drt.barsAgo ?? 999) : drt.kind === 'ob' ? 0 : 999,
  );
  out.rank = (3 - tier) * 10_000 + Math.min(fresh, 999) * 10 - (drt.star ? 2 : 0) - (drt.nine ? 1 : 0);
  return out;
}

// ─────────────────────────────── Performance ───────────────────────────────

export interface DrtCdxStats {
  trades: number;
  wins: number;
  losses: number;
  voids: number;
  winRate: number;
  /** Mean R of the wins (CDX's AVG RUNNER). */
  avgR: number;
}

export interface DrtCdxPerf {
  /** CDX trades whose entry bar had the DRT Predictor agreeing (closed ones are scored; open ones are listed). */
  agreed: CdxTrade[];
  /** The scores of the agreed trades and of every CDX trade (the comparison). */
  stats: DrtCdxStats;
  all: DrtCdxStats;
}

/**
 * CDX trades taken only when the DRT Predictor agreed at their entry bar. `minTier` 3 = DRT firing (program / OB)
 * at the entry, 2 = DRT at least agreeing by zone. The DRT read at entry bar i uses bars[0..i] only (one DRT run per
 * entry bar, no look-ahead); `maxRuns` bounds the cost to the newest N CDX trades, and "all" is scored over the same N.
 */
export function drtCdxPerformance(
  bars: readonly CdxBar[],
  cdx: CdxResult,
  drtParams: PredParams,
  opts: { recent: number; minTier: 2 | 3; maxRuns?: number },
): DrtCdxPerf {
  const maxRuns = opts.maxRuns ?? 80;
  const cand = cdx.trades.slice(-maxRuns);
  const reads = new Map<number, DrtRead>();
  const agreed: CdxTrade[] = [];
  for (const t of cand) {
    let r = reads.get(t.i);
    if (!r) {
      const upto = bars.slice(0, t.i + 1);
      r = readDrt(runDrtPredictor(upto, drtParams), upto.length, opts.recent);
      reads.set(t.i, r);
    }
    const firing = r.kind === 'program' || r.kind === 'ob';
    if (r.dir === t.dir && (opts.minTier === 2 || firing)) agreed.push(t);
  }
  const score = (ts: readonly CdxTrade[]): DrtCdxStats => {
    const s = cdxStats(ts, bars);
    return { trades: s.trades, wins: s.wins, losses: s.losses, voids: s.voids, winRate: s.winRate, avgR: s.avgR };
  };
  return { agreed, stats: score(agreed), all: score(cand) };
}

/** Sum several assets' stats (the scanner's performance panel). */
export function sumStats(list: readonly DrtCdxStats[]): DrtCdxStats {
  let trades = 0, wins = 0, losses = 0, voids = 0, sumW = 0;
  for (const s of list) {
    trades += s.trades;
    wins += s.wins;
    losses += s.losses;
    voids += s.voids;
    sumW += s.avgR * s.wins;
  }
  return { trades, wins, losses, voids, winRate: wins + losses ? (wins * 100) / (wins + losses) : 0, avgR: wins ? sumW / wins : 0 };
}
