/**
 * ATS Sniper: port of the user's Pine v6 script "ATS Order Flow Sniper" (itself a rebuild from a public description).
 *  - Big print: the largest up (down) volume of any smaller candle inside a bar, above mean + k × stdev of the last
 *    `printLen` bars. Its close is the level to watch for `battleBars` bars.
 *  - AGG: price pushes on from the level and holds it: a limit entry just past the level, with the VWAP trend.
 *  - ABS: price cannot advance and closes back through the level: entry at the close the other way, at a stretched VWAP.
 *  - Targets are the next two session-VWAP deviation lines. Part closes at TP1, the stop can move to entry.
 *  - Charts of 5 minutes or less; closed bars only. In a bar that reaches both, the stop counts first.
 * Pure and DOM-free; the smaller candles come from the caller (`bursts`).
 */
import { priceStep } from './ofSniperHvn';
import { lt } from './marketplaceSuite';

export interface AtsBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}
export type AtsFilter = 'Strict' | 'Balanced' | 'Loose';
export type AtsSession = 'London + NY' | 'London' | 'New York' | 'Asia' | 'Custom';
export interface AtsParams {
  filter: AtsFilter;
  session: AtsSession;
  customSess: string;
  customTz: string;
  printLen: number;
  battleBars: number;
  pushAtr: number;
  holdAtr: number;
  absAtr: number;
  absStretch: boolean;
  slopeLen: number;
  overZ: number;
  boxAtr: number;
  pendBars: number;
  minStopAtr: number;
  /** Price units; 0 = two price steps. */
  spread: number;
  minTpAtr: number;
  /** Share closed at TP1, 0–100 %. */
  tp1Pct: number;
  beOnTp1: boolean;
  newsOn: boolean;
  newsMult: number;
  newsCool: number;
}
export const ATS_DEFAULTS: AtsParams = {
  filter: 'Balanced', session: 'London + NY', customSess: '0800-1700', customTz: 'America/New_York',
  printLen: 100,
  battleBars: 6, pushAtr: 0.6, holdAtr: 0.25, absAtr: 0.3, absStretch: true, slopeLen: 10, overZ: 2.5,
  boxAtr: 0.3, pendBars: 10, minStopAtr: 0.8, spread: 0, minTpAtr: 0.25, tp1Pct: 50, beOnTp1: true,
  newsOn: true, newsMult: 3, newsCool: 5,
};
export const ATS_FILTERS: Record<AtsFilter, { sigK: number; stretchZ: number; minRR: number }> = {
  Strict: { sigK: 2.5, stretchZ: 1.5, minRR: 1.5 },
  Balanced: { sigK: 2, stretchZ: 1, minRR: 1.2 },
  Loose: { sigK: 1.5, stretchZ: 0.5, minRR: 1 },
};
const SESSIONS: Record<Exclude<AtsSession, 'Custom'>, [hours: string, tz: string]> = {
  'London + NY': ['0300-1700', 'America/New_York'],
  London: ['0800-1630', 'Europe/London'],
  'New York': ['0800-1700', 'America/New_York'],
  Asia: ['0900-1800', 'Asia/Tokyo'],
};
export const ATS_SESSIONS = [...Object.keys(SESSIONS), 'Custom'] as AtsSession[];
export const ATS_ZONES = ['America/New_York', 'Europe/London', 'Asia/Tokyo', 'UTC'];
/** The script gives signals on charts of 5 minutes or less. */
export const ATS_MAX_TF = 300_000;

/** The largest one-sided smaller candle inside a chart bar. */
export interface AtsBurst {
  buy: number;
  sell: number;
  buyLvl?: number;
  sellLvl?: number;
}
export interface AtsTrade {
  /** Signal bar; `fillI` = the bar it was filled on (AGG waits for its limit). */
  i: number;
  fillI?: number;
  dir: 1 | -1;
  type: 'AGG' | 'ABS';
  level: number;
  entry: number;
  stop: number;
  tp1: number;
  tp2: number;
  risk: number;
  rr2: number;
  tp1I?: number;
  exitI?: number;
  exit?: number;
  how?: 'SL' | 'BE' | 'TP2' | 'Session end' | 'No fill';
  r?: number;
}
export interface AtsPrint {
  i: number;
  dir: 1 | -1;
  level: number;
  /** Size against its threshold. */
  ratio: number;
}
export interface AtsResult {
  inSess: boolean[];
  vwap: number[];
  dev: number[];
  prints: AtsPrint[];
  trades: AtsTrade[];
  /** Pending or live. */
  open?: AtsTrade;
  /** First bar of the current (or last) session. */
  sessFrom: number;
}

/** Groups smaller candles (oldest first) into the chart bars; bars outside `from`…`to` stay undefined = not known. */
export function atsBursts(bars: readonly AtsBar[], tfMs: number, sub: readonly AtsBar[], from: number, to: number, alignPrice = false): Array<AtsBurst | undefined> {
  let k = 0;
  return bars.map((b) => {
    const end = b.t + tfMs;
    if (b.t < from || end > to) return undefined;
    while (k < sub.length && sub[k].t < b.t) k++;
    const out: AtsBurst = { buy: 0, sell: 0 };
    let last = NaN;
    for (; k < sub.length && sub[k].t < end; k++) {
      const { o, c, v } = sub[k];
      const buy = c > o ? v : c < o ? 0 : v / 2;
      const sell = v - buy;
      if (buy > out.buy) [out.buy, out.buyLvl] = [buy, c];
      if (sell > out.sell) [out.sell, out.sellLvl] = [sell, c];
      last = c;
    }
    // Volume from another market: move its level by the price difference between the two at the bar's close.
    if (alignPrice && Number.isFinite(last)) {
      if (out.buyLvl !== undefined) out.buyLvl += b.c - last;
      if (out.sellLvl !== undefined) out.sellLvl += b.c - last;
    }
    return out;
  });
}

const HOUR = 3_600_000;
export function atsInSession(p: Pick<AtsParams, 'session' | 'customSess' | 'customTz'>): (t: number) => boolean {
  const [hours, tz] = p.session === 'Custom' ? [p.customSess, p.customTz] : SESSIONS[p.session];
  const m = /^(\d\d)(\d\d)-(\d\d)(\d\d)$/.exec(hours);
  if (!m) return () => false;
  const a = Number(m[1]) * 60 + Number(m[2]), z = (Number(m[3]) * 60 + Number(m[4])) % 1440;
  return (t) => {
    const h = Math.floor(t / HOUR) * HOUR;
    const min = (lt(h, tz).minutes + (t - h) / 60_000) % 1440;
    return a < z ? min >= a && min < z : min >= a || min < z;
  };
}

export function runAtsSniper(b: readonly AtsBar[], bursts: ReadonlyArray<AtsBurst | undefined>, p: AtsParams, tfMs: number, tick?: number): AtsResult {
  const n = b.length;
  const F = ATS_FILTERS[p.filter];
  const isIn = atsInSession(p);
  const tfOk = tfMs <= ATS_MAX_TF;
  const out: AtsResult = { inSess: [], vwap: [], dev: [], prints: [], trades: [], sessFrom: 0 };
  const { vwap, dev } = out;
  const part = p.tp1Pct / 100;
  let cv = 0, cpv = 0, cpv2 = 0;
  let atr = NaN, trSum = 0;
  let lastAbn = -1000;
  let battle: { side: 1 | -1; level: number; i: number; atr: number; hi: number; lo: number } | undefined;
  let tr: AtsTrade | undefined;
  /** Mean + k × stdev of the previous `printLen` bars; NaN until all of them are known. */
  const threshold = (i: number, f: 'buy' | 'sell') => {
    if (i < p.printLen) return NaN;
    let s = 0, s2 = 0;
    for (let k = i - p.printLen; k < i; k++) {
      const v = bursts[k]?.[f];
      if (v === undefined) return NaN;
      s += v;
      s2 += v * v;
    }
    const mean = s / p.printLen;
    return mean + F.sigK * Math.sqrt(Math.max(0, s2 / p.printLen - mean * mean));
  };

  for (let i = 0; i < n; i++) {
    const x = b[i];
    const range = i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l;
    if (i < 14) {
      trSum += range;
      if (i === 13) atr = trSum / 14;
    } else atr = (atr * 13 + range) / 14;

    const inS = isIn(x.t);
    const start = inS && !out.inSess[i - 1];
    out.inSess.push(inS);
    if (start) {
      cv = cpv = cpv2 = 0;
      battle = undefined;
      out.sessFrom = i;
    }
    if (inS) {
      const typ = (x.h + x.l + x.c) / 3;
      cv += x.v;
      cpv += typ * x.v;
      cpv2 += typ * typ * x.v;
    }
    const vw = inS && cv > 0 ? cpv / cv : NaN;
    const sd = inS && cv > 0 ? Math.sqrt(Math.max(cpv2 / cv - vw * vw, 0)) : NaN;
    vwap.push(vw);
    dev.push(sd);
    if (p.newsOn && x.h - x.l > p.newsMult * atr) lastAbn = i;

    const u = bursts[i];
    const thB = u && tfOk ? threshold(i, 'buy') : NaN, thS = u && tfOk ? threshold(i, 'sell') : NaN;
    const bigBuy = thB > 0 && u!.buy > thB && u!.buyLvl !== undefined;
    const bigSell = thS > 0 && u!.sell > thS && u!.sellLvl !== undefined;
    if (bigBuy) out.prints.push({ i, dir: 1, level: u!.buyLvl!, ratio: u!.buy / thB });
    if (bigSell) out.prints.push({ i, dir: -1, level: u!.sellLvl!, ratio: u!.sell / thS });

    // ── The pending or live trade ──
    if (tr && tr.fillI === undefined) {
      const filled = tr.dir === 1 ? x.l <= tr.entry : x.h >= tr.entry;
      const invalid = tr.dir === 1 ? x.c < tr.stop : x.c > tr.stop;
      if (!inS || invalid || (i - tr.i > p.pendBars && !filled)) {
        tr.how = 'No fill';
        tr.exitI = i;
        tr = undefined;
      } else if (filled) tr.fillI = i;
    }
    // An ABS trade is filled at its signal's close, so it is managed from the next bar on; an AGG from its fill bar.
    if (tr?.fillI !== undefined) {
      const { dir, entry, risk } = tr;
      const rOf = (px: number) => ((px - entry) * dir) / risk;
      const hit = (px: number) => (dir === 1 ? x.h >= px : x.l <= px);
      const toBe = tr.tp1I !== undefined && p.beOnTp1;
      const stop = toBe ? entry : tr.stop;
      if (dir === 1 ? x.l <= stop : x.h >= stop) {
        tr.how = toBe ? 'BE' : 'SL';
        tr.exit = stop;
      } else {
        if (tr.tp1I === undefined && hit(tr.tp1)) tr.tp1I = i;
        if (tr.tp1I !== undefined && hit(tr.tp2)) {
          tr.how = 'TP2';
          tr.exit = tr.tp2;
        } else if (!inS) {
          tr.how = 'Session end';
          tr.exit = b[i - 1].c;
        }
      }
      if (tr.how) {
        tr.exitI = i;
        tr.r = tr.tp1I === undefined ? (tr.how === 'SL' ? -1 : rOf(tr.exit!)) : part * rOf(tr.tp1) + (1 - part) * rOf(tr.exit!);
        tr = undefined;
      }
    }

    // ── Battles ──
    if (!tfOk || !inS) continue;
    const side = bigBuy && (!bigSell || u!.buy / thB >= u!.sell / thS) ? 1 : bigSell ? -1 : 0;
    if (side) {
      battle = { side, level: side === 1 ? u!.buyLvl! : u!.sellLvl!, i, atr, hi: x.h, lo: x.l };
      continue;
    }
    if (!battle) continue;
    battle.hi = Math.max(battle.hi, x.h);
    battle.lo = Math.min(battle.lo, x.l);
    if (i - battle.i > p.battleBars) {
      battle = undefined;
      continue;
    }
    if (tr || i - lastAbn <= p.newsCool || !(sd > 0)) continue;
    const { side: s, level: L, atr: A } = battle;
    // Seen from the print's side: how far price went with it, how far it came back, and where it closed.
    const ahead = s === 1 ? battle.hi - L : L - battle.lo;
    const back = s === 1 ? L - battle.lo : battle.hi - L;
    const close = (x.c - L) * s;
    const type = ahead >= p.pushAtr * A && back < p.holdAtr * A && close > 0 ? 'AGG' : ahead <= p.absAtr * A && close < 0 ? 'ABS' : undefined;
    if (!type) continue;
    const dir = (type === 'AGG' ? s : -s) as 1 | -1;
    const z = (x.c - vw) / sd;
    const slope = (vw - vwap[i - p.slopeLen]) * dir;
    if (type === 'AGG' ? !((x.c - vw) * dir > 0 && slope >= 0) : p.absStretch && !(-z * dir >= F.stretchZ)) continue;
    if (z * dir > p.overZ) continue;
    const entry = type === 'AGG' ? L + dir * p.boxAtr * A : x.c;
    const far = dir === 1 ? battle.lo : battle.hi;
    const base = type === 'ABS' ? far : dir === 1 ? Math.min(L, far) : Math.max(L, far);
    const risk = Math.max(Math.abs(entry - base), p.minStopAtr * A) + (p.spread > 0 ? p.spread : 2 * (tick ?? priceStep(b.slice(Math.max(0, i - 299), i + 1))));
    const [tp1, tp2] = [-3, -2, -1, 0, 1, 2, 3].map((k) => vw + dir * k * sd).filter((lv) => (lv - entry) * dir >= p.minTpAtr * A);
    if (tp2 === undefined || Math.abs(tp1 - entry) / risk < F.minRR) continue;
    tr = { i, fillI: type === 'ABS' ? i : undefined, dir, type, level: L, entry, stop: entry - dir * risk, tp1, tp2, risk, rr2: Math.abs(tp2 - entry) / risk };
    out.trades.push(tr);
    battle = undefined;
  }
  out.open = tr;
  return out;
}
