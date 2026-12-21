/**
 * Community scanner engine: runs one Community indicator / strategy (communityPack.ts, communityStrategies.ts) on a
 * market's bars and turns its outputs into a scanner row — the live trade (entry, stop, target and how far price is
 * from each), the latest BUY / SELL and its age, and the market's own record from the same trade engine (win rate,
 * average R or %, profit factor, trade count). Used by src/ui/communityScanMount.ts and the tests.
 *
 * Every Community def returns the runTrades outputs (buy, sell, entry, sl, tp, _r, _pct, _pos), so one reader covers
 * them all. Closed bars only; nothing is traded.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { defaultInputs, type IndicatorDef, type Inputs, type SeriesOut } from './library';
import { COMMUNITY_INDICATORS } from './communityPack';
import { COMMUNITY_STRATEGIES } from './communityStrategies';
import { toOhlcv } from './platformScan';

export const COMMUNITY_ALL: IndicatorDef[] = [...COMMUNITY_INDICATORS, ...COMMUNITY_STRATEGIES];
const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

export interface CommunityRecord {
  /** Closed trades. */
  n: number;
  wins: number;
  /** Average result in R (trades with a stop) and in % (all trades). */
  avgR: number;
  avgPct: number;
  /** Gross win ÷ gross loss in % terms (Infinity when there was no loss). */
  pf: number;
}
/** Record of every closed trade the indicator's own engine took on these bars. */
export function communityRecord(out: SeriesOut): CommunityRecord {
  const r = out._r ?? [];
  const pct = out._pct ?? [];
  let n = 0;
  let wins = 0;
  let sumR = 0;
  let nR = 0;
  let sumP = 0;
  let gw = 0;
  let gl = 0;
  for (let i = 0; i < pct.length; i++) {
    if (!fin(pct[i])) continue;
    n++;
    sumP += pct[i];
    if (pct[i] > 0) {
      wins++;
      gw += pct[i];
    } else gl -= pct[i];
    if (fin(r[i])) {
      sumR += r[i];
      nR++;
    }
  }
  return { n, wins, avgR: nR ? sumR / nR : NaN, avgPct: n ? sumP / n : 0, pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : 0 };
}

const px = (v: number) => (fin(v) ? Number(v.toPrecision(6)) : '—');
const pctFrom = (a: number, b: number) => ((a - b) / b) * 100;

/** Scanner row for one asset. A fresh BUY / SELL ranks highest, then an open trade, then the last signal. */
export function communityScanHit(def: IndicatorDef, bars: readonly (CrtBar & { v?: number })[], o: { inputs?: Inputs; recent?: number } = {}): ScanHit {
  const d = toOhlcv(bars);
  const out = def.compute(d, { ...defaultInputs(def), ...(o.inputs ?? {}) });
  const n = bars.length;
  const last = n - 1;
  const price = d.close[last];
  const recent = o.recent ?? 3;
  let sigI = -1;
  let sigDir: 1 | -1 = 1;
  for (let i = last; i >= 0; i--) {
    if (fin(out.buy?.[i])) {
      sigI = i;
      sigDir = 1;
      break;
    }
    if (fin(out.sell?.[i])) {
      sigI = i;
      sigDir = -1;
      break;
    }
  }
  const ago = sigI >= 0 ? last - sigI : Infinity;
  const pos = out._pos?.[last] ?? 0;
  const en = out.entry?.[last];
  const sl = out.sl?.[last];
  const tp = out.tp?.[last];
  const rec = communityRecord(out);
  const side = (d: number) => (d > 0 ? 'BUY' : 'SELL');
  const open = pos !== 0 && fin(en);
  let stage: string;
  let rank: number;
  if (sigI >= 0 && ago === 0) {
    stage = 'signal now';
    rank = 6;
  } else if (sigI >= 0 && ago <= recent && open && pos === sigDir) {
    stage = `signal · ${ago} bar${ago > 1 ? 's' : ''} ago`;
    rank = 5;
  } else if (open) {
    stage = `in trade · ${pos > 0 ? 'long' : 'short'}`;
    rank = 4;
  } else if (sigI >= 0) {
    stage = `last ${side(sigDir)} ${ago} bars ago · flat`;
    rank = 1;
  } else {
    stage = 'no signal yet';
    rank = 0;
  }
  const lines: string[] = [];
  if (open) {
    const r = fin(sl) ? Math.abs(en - sl) : NaN;
    const nowR = fin(r) && r > 0 ? (pos * (price - en)) / r : NaN;
    lines.push(`Entry ${px(en)} · now ${fin(nowR) ? `${nowR >= 0 ? '+' : ''}${nowR.toFixed(2)} R` : `${(pos * pctFrom(price, en)).toFixed(2)} %`}`);
    if (fin(sl)) lines.push(`Stop ${px(sl)} (${Math.abs(pctFrom(sl, price)).toFixed(2)} % away)`);
    if (fin(tp)) lines.push(`Target ${px(tp)} (${Math.abs(pctFrom(tp, price)).toFixed(2)} % away)`);
  } else lines.push('Flat — waiting for the next signal');
  const winPct = rec.n ? Math.round((rec.wins / rec.n) * 100) : 0;
  const marks: NonNullable<ScanHit['marks']> = [];
  if (open) {
    marks.push({ price: en, label: 'Entry', color: '#e0e0e0' });
    if (fin(sl)) marks.push({ price: sl, label: 'Stop', color: '#ef5350', dash: true });
    if (fin(tp)) marks.push({ price: tp, label: 'Target', color: '#26a69a', dash: true });
  } else marks.push({ price, label: def.short, color: sigDir > 0 ? '#26a69a' : '#ef5350' });
  const dir = rank >= 4 ? ((open ? pos : sigDir) as 1 | -1) : undefined;
  return {
    stage,
    rank,
    dir,
    at: sigI >= 0 ? bars[sigI].t : undefined,
    lines,
    record: rec.n ? `${winPct} % wins · ${rec.n} trades` : 'no trades yet',
    recordSub: rec.n ? `${fin(rec.avgR) ? `avg ${rec.avgR >= 0 ? '+' : ''}${rec.avgR.toFixed(2)} R · ` : ''}avg ${rec.avgPct >= 0 ? '+' : ''}${rec.avgPct.toFixed(2)} % · PF ${Number.isFinite(rec.pf) ? rec.pf.toFixed(2) : '∞'}` : '',
    key: sigI >= 0 ? `${sigDir}|${bars[sigI].t}` : 'none',
    price,
    distPct: open ? Math.abs(pctFrom(price, en)) : undefined,
    tags: [open ? 'open' : 'flat', ...(rec.n >= 10 && rec.pf > 1.2 ? ['edge'] : [])],
    marks,
  };
}
