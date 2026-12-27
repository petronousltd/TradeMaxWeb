/**
 * Trade-list scanner rows (pure): the chart strategies that draw trades from closed candles — DRT, NY 9AM FVG,
 * 9:30 ORB, 5-Step OTE, Session IFVG, 1m HA Doji, Double RSI, CDX, Alchemist / Trading Alchemy — turned into the
 * generic multi-asset scanner's row (src/ui/indicatorScanMount.ts ScanHit): the market's most actionable setup —
 * an open trade, else a limit waiting for its fill, else a trade that just closed at TP / SL — with its plan
 * (entry · SL · TP · R:R), the alert picture's price lines (drawn from the setup's candle) and the market's own record.
 *
 * Each strategy's adapter below maps the SAME engine output the chart draws into ScanTrades (no rule of its own).
 * Stage words match src/notify/rules.ts SCAN_STAGES (setup / entry / TP-SL in Notifications). The key holds the
 * setup's candle, side, entry and stage — never the scan time — so a setup alerts once per stage.
 */
import type { ScanHit } from './crtIrlScan';
import { keyPx } from './scanAlerts';
import type { DrtRange, DrtTrade } from './drt';
import type { OrbDay } from './nyOrbFvg';
import type { Orb930Day } from './orb930';
import type { OteResult } from './fiveStepOte';
import type { SliDay } from './sessionIfvg';
import type { HdResult } from './haDoji';
import type { DrsiResult } from './doubleRsi';
import type { CdxResult } from './cdx';
import type { AlcResult } from './alchemist';
import type { AlResult } from './tradingAlchemy';

export interface ScanTrade {
  /** Time of the setup's own candle (signal / range / sweep) — its identity. */
  t: number;
  dir: 1 | -1;
  entry: number;
  /** The first stop: the risk of the trade, which R counts in. */
  stop: number;
  /** Where a trailed stop stands now (shown for an open trade). */
  stopNow?: number;
  target?: number;
  /** false = a limit waiting for its fill. */
  filled: boolean;
  /** Time of the candle it filled on, when that is not the setup's own. */
  fillT?: number;
  /** How it ended; undefined while open (or waiting). win / loss / even = closed by a trail or a rule, not at TP / SL. */
  how?: 'target' | 'stop' | 'time' | 'win' | 'loss' | 'even';
  exitT?: number;
  /** Result in R. */
  r?: number;
  /** A second line under the plan, e.g. the setup's grade. */
  note?: string;
}

export interface TradesScanOpts {
  /** Time of the last closed bar and the bar length (how recent an exit is). */
  lastT: number;
  tfMs: number;
  /** Last price (distance to a waiting limit). */
  price: number;
  /** A trade that closed within this many bars still shows its TP / SL (default 3). */
  recentBars?: number;
}

const fmt = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : String(Number(v.toPrecision(6))));
const ok = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v);

/** Reward : risk (undefined without a valid target). */
export function tradeRR(x: Pick<ScanTrade, 'dir' | 'entry' | 'stop' | 'target'>): number | undefined {
  const risk = (x.entry - x.stop) * x.dir;
  if (!ok(x.target) || !(risk > 0)) return undefined;
  const rew = (x.target - x.entry) * x.dir;
  return rew > 0 ? rew / risk : undefined;
}

/** "entry 1.085 · SL 1.082 · TP 1.091 · R:R 2.0" (the alert line's plan; src/notify/rules.ts planFromText reads it). */
export function tradePlanLine(x: Pick<ScanTrade, 'dir' | 'entry' | 'stop' | 'target'>): string {
  const rr = tradeRR(x);
  return `entry ${fmt(x.entry)} · SL ${fmt(x.stop)}${ok(x.target) ? ` · TP ${fmt(x.target)}` : ''}${rr !== undefined ? ` · R:R ${rr.toFixed(1)}` : ''}`;
}

/** R of a closed trade (its own r, else from the exit kind). */
const rOf = (x: ScanTrade): number | undefined => {
  if (ok(x.r)) return x.r;
  if (x.how === 'stop') return -1;
  if (x.how === 'target') return tradeRR(x);
  return undefined;
};

export function tradesScanHit(trades: readonly ScanTrade[], o: TradesScanOpts): ScanHit {
  const valid = trades.filter((x) => ok(x.entry) && ok(x.stop) && x.entry !== x.stop);
  const closed = valid.filter((x) => x.filled && x.how !== undefined);
  const rs = closed.map(rOf).filter(ok);
  const wins = rs.filter((r) => r > 0).length;
  const total = rs.reduce((a, b) => a + b, 0);
  const record = rs.length ? `${Math.round((wins / rs.length) * 100)}% win · ${rs.length} trades` : 'no closed trades';
  const recordSub = rs.length ? `avg ${(total / rs.length >= 0 ? '+' : '')}${(total / rs.length).toFixed(2)}R · total ${total >= 0 ? '+' : ''}${total.toFixed(1)}R` : '';
  const byT = [...valid].sort((a, b) => a.t - b.t);
  const last = <T>(xs: T[]) => xs[xs.length - 1];
  const open = last(byT.filter((x) => x.filled && x.how === undefined));
  const waiting = last(byT.filter((x) => !x.filled && x.how === undefined));
  const recent = (o.recentBars ?? 3) * o.tfMs;
  const ended = last(byT.filter((x) => x.filled && x.how !== undefined && x.exitT !== undefined && o.lastT - x.exitT <= recent).sort((a, b) => (a.exitT ?? 0) - (b.exitT ?? 0)));

  let x: ScanTrade | undefined;
  let stage: string;
  let id: string;
  let rank: number;
  if (open) [x, stage, id, rank] = [open, 'in trade', 'open', 7];
  else if (waiting) [x, stage, id, rank] = [waiting, 'setup · limit waiting', 'limit', 5];
  else if (ended) {
    x = ended;
    const r = rOf(ended);
    const rTxt = r !== undefined ? ` ${r >= 0 ? '+' : ''}${r.toFixed(2)}R` : '';
    id = ended.how!;
    if (ended.how === 'target') [stage, rank] = [`TP hit${rTxt}`, 4];
    else if (ended.how === 'stop') [stage, rank] = [`SL hit${rTxt}`, 4];
    else if (ended.how === 'win') [stage, rank] = [`won${rTxt}`, 4];
    else if (ended.how === 'loss') [stage, rank] = [`lost${rTxt}`, 4];
    else if (ended.how === 'even') [stage, rank] = ['closed at break-even', 2];
    else [stage, rank] = [`closed on time${rTxt}`, 2];
  } else return { stage: 'no live setup', rank: 0, lines: [], record, recordSub, key: '', price: o.price };

  if (x === open && ok(x.stopNow)) x = { ...x, stop: x.stopNow };
  const marks: NonNullable<ScanHit['marks']> = [
    { price: x.entry, label: 'Entry', color: '#e8ecf4', t: x.t },
    { price: x.stop, label: 'SL', color: '#ef5350', t: x.t },
  ];
  if (ok(x.target)) marks.push({ price: x.target, label: 'TP', color: '#26a69a', t: x.t });
  return {
    stage,
    rank,
    dir: x.dir,
    at: x.t,
    lines: x.note ? [tradePlanLine(x), x.note] : [tradePlanLine(x)],
    record,
    recordSub,
    key: `${x.t}|${x.dir}|${keyPx(x.entry)}|${id}`,
    price: o.price,
    distPct: id === 'limit' && o.price > 0 ? (Math.abs(o.price - x.entry) / o.price) * 100 : undefined,
    marks,
  };
}

// ── Adapters: each strategy's engine output → ScanTrades ──
type TBar = { t: number };
const tAt = (bars: readonly TBar[], i: number | undefined): number | undefined => (i !== undefined && bars[i] ? bars[i].t : undefined);

/** DRT: filled trades (identity = the range's confirmation candle) and the range still waiting for its entry. */
export function drtScanTrades(res: { ranges: readonly DrtRange[]; trades: readonly DrtTrade[]; expiry: number }, bars: readonly TBar[]): ScanTrade[] {
  const L = bars.length - 1;
  const out: ScanTrade[] = res.trades.map((x) => ({
    t: tAt(bars, x.range.defI) ?? bars[x.i].t,
    dir: x.dir as 1 | -1,
    entry: x.entry,
    stop: x.stop,
    target: x.target,
    filled: true,
    how: x.how === 'open' ? undefined : x.how,
    exitT: x.how === 'open' ? undefined : tAt(bars, x.exitI),
    r: x.r,
  }));
  const waiting = [...res.ranges].reverse().find((r) => r.fillI === undefined && !r.dead && L - r.defI < res.expiry && Number.isFinite(r.entry));
  if (waiting) out.push({ t: bars[waiting.defI].t, dir: waiting.dir as 1 | -1, entry: waiting.entry, stop: waiting.stop, target: waiting.target, filled: false });
  return out;
}

/** NY 9AM FVG / 9:30 ORB: one trade per day (identity = the FVG's candle). */
export function orbScanTrades(days: ReadonlyArray<OrbDay | Orb930Day>, bars: readonly TBar[]): ScanTrade[] {
  const out: ScanTrade[] = [];
  for (const d of days) {
    const x = d.trade;
    if (!x) continue;
    out.push({ t: tAt(bars, d.fvg?.i) ?? bars[x.i].t, dir: x.dir, entry: x.entry, stop: x.stop, target: x.target, filled: true, how: x.how, exitT: x.how ? tAt(bars, x.exitI) : undefined, r: x.r });
  }
  return out;
}

/** 5-Step OTE: OTE limit waiting (status 'order'), filled, done (identity = the sweep candle). */
export function oteScanTrades(res: OteResult, bars: readonly TBar[]): ScanTrade[] {
  const out: ScanTrade[] = [];
  for (const s of res.setups) {
    if (s.entry === undefined || s.stop === undefined || !(s.status === 'order' || s.status === 'filled' || s.status === 'done')) continue;
    if (s.status === 'done' && s.fillI === undefined) continue;
    out.push({ t: bars[s.sweepI].t, dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, filled: s.fillI !== undefined, how: s.status === 'done' ? s.how : undefined, exitT: s.status === 'done' ? tAt(bars, s.exitI) : undefined, r: s.r });
  }
  return out;
}

/** Session IFVG: entry at the inversion (identity = the Asia-level sweep candle). */
export function sliScanTrades(days: readonly SliDay[], bars: readonly TBar[]): ScanTrade[] {
  const out: ScanTrade[] = [];
  for (const d of days)
    for (const s of d.setups) {
      if (s.entry === undefined || s.stop === undefined || s.invI === undefined) continue;
      out.push({ t: bars[s.sweepI].t, dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, filled: true, how: s.how, exitT: s.how ? tAt(bars, s.exitI) : undefined, r: s.r });
    }
  return out;
}

/** 1m HA Doji: fill at the doji's close (identity = the doji candle). */
export function hdScanTrades(res: HdResult, bars: readonly TBar[]): ScanTrade[] {
  return res.trades.map((x) => ({ t: bars[x.i].t, dir: x.dir, entry: x.entry, stop: x.stop, target: x.target, filled: true, how: x.how, exitT: x.how ? tAt(bars, x.exitI) : undefined, r: x.r }));
}

/** Double RSI: entry at the signal candle's close; RSI / time exits count as won / lost. */
export function drsiScanTrades(res: DrsiResult, bars: readonly TBar[]): ScanTrade[] {
  return res.trades.map((x) => {
    const o = x.outcome;
    const how: ScanTrade['how'] = !o ? undefined : o.how === 'tp' ? 'target' : o.how === 'sl' ? 'stop' : o.r > 0 ? 'win' : 'loss';
    return { t: bars[x.i].t, dir: x.dir, entry: x.entry, stop: x.stop, target: Number.isFinite(x.tp) ? x.tp : undefined, filled: true, how, exitT: o ? tAt(bars, o.exitI) : undefined, r: o?.r };
  });
}

/** CDX: trades (target = T1; a void is skipped) and the OTE limit waiting after the last bar. */
export function cdxScanTrades(res: CdxResult, bars: readonly TBar[]): ScanTrade[] {
  const out: ScanTrade[] = [];
  for (const x of res.trades) {
    if (x.exit === 'void' || x.res === 0) continue;
    const how: ScanTrade['how'] = x.res === undefined ? undefined : x.exit === 'stop' ? 'stop' : x.res === 1 ? 'win' : 'loss';
    out.push({ t: bars[x.i].t, dir: x.dir, entry: x.entry, stop: x.stop, target: x.t1, filled: true, how, exitT: how ? tAt(bars, x.exitI) : undefined, r: how === 'stop' ? -1 : x.r });
  }
  if (res.ote) out.push({ t: tAt(bars, res.ote.sigI) ?? bars[bars.length - 1].t, dir: res.ote.dir, entry: res.ote.level, stop: res.ote.org, target: res.ote.end, filled: false });
  return out;
}

/** Alchemist (SMC): POI → sweep → shift setups (identity = the shift candle); cancelled ones are dropped. */
export function alchemistScanTrades(res: AlcResult, bars: readonly TBar[]): ScanTrade[] {
  const out: ScanTrade[] = [];
  for (const s of res.setups) {
    if (s.outcome === 'cancelled') continue;
    const how: ScanTrade['how'] = s.outcome === 'win' ? 'target' : s.outcome === 'loss' ? 'stop' : s.outcome === 'timeout' ? 'time' : undefined;
    out.push({ t: bars[s.iShift].t, dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, filled: s.iFill !== undefined, how, exitT: how ? tAt(bars, s.iExit) : undefined, r: s.r });
  }
  return out;
}

/** Trading Alchemy families: trades exit by the strategy's own rules (trail / reverse), so closes are won / lost. */
export function alchemyScanTrades(res: AlResult, bars: readonly TBar[]): ScanTrade[] {
  return res.trades.map((x) => ({ t: bars[x.i].t, dir: x.dir, entry: x.entry, stop: x.stop0, filled: true, how: x.open ? undefined : x.r > 0 ? 'win' : 'loss', exitT: x.open ? undefined : tAt(bars, x.exitI), r: x.r }));
}
