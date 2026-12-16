/**
 * Option-derived price levels for the main chart: call / put walls and gamma flip (dealer GEX, expiries within
 * `maxDte`), max pain and the ±1σ expected move of the front expiry. The chart's instrument is matched to the chain's
 * underlying: exact (AAPL ↔ AAPL), or a proxy (ES / MES futures, SPY ↔ SPX, NQ ↔ NDX, RTY ↔ RUT…) whose levels are
 * scaled by the live price ratio — the usual way GEX levels are carried from SPX to ES (it absorbs the basis).
 */
import { computeGex, maxPain } from '../analysis/options';
import { dteOf, ofExpiry, toOptionQuotes, type UsChain } from './chain';
import { expiryVols } from './vol';

export interface OptionLevels {
  symbol: string;
  spot: number;
  callWall?: number;
  putWall?: number;
  gammaFlip?: number;
  maxPain?: number;
  /** Front expiry (≥ 1 DTE) used for max pain and the expected move. */
  frontExp?: string;
  emUp?: number;
  emDn?: number;
}

export function optionLevels(chain: UsChain, now = Math.max(Date.now(), chain.asOf), maxDte = 45): OptionLevels {
  const qs = toOptionQuotes(chain);
  const near = chain.expiries.filter((e) => dteOf(e, now) <= maxDte);
  const nearExp = new Set(near.map((e) => ofExpiry(chain, e)[0]?.expiry).filter((x): x is number => x !== undefined));
  const g = computeGex(nearExp.size ? qs.filter((q) => nearExp.has(q.expiry)) : qs, chain.spot, { now });
  const front = chain.expiries.find((e) => dteOf(e, now) >= 1) ?? chain.expiries[0];
  const frontMs = front ? ofExpiry(chain, front)[0]?.expiry : undefined;
  const mp = frontMs !== undefined ? maxPain(toOptionQuotes(chain, true), frontMs) : undefined;
  const em = front ? expiryVols(chain, now).find((v) => v.expDate === front)?.emStraddle : undefined;
  return {
    symbol: chain.symbol,
    spot: chain.spot,
    callWall: g.callWall,
    putWall: g.putWall,
    gammaFlip: g.gammaFlip,
    maxPain: mp?.strike,
    frontExp: front,
    emUp: em ? chain.spot + em : undefined,
    emDn: em ? chain.spot - em : undefined,
  };
}

/** Index ↔ ETF / futures / CFD families: any member's chain can be drawn on any other member's chart (scaled). */
const FAMILIES: ReadonlyArray<ReadonlyArray<string>> = [
  ['SPX', 'SPY', 'XSP', 'ES', 'MES', 'US500', 'SPX500', 'SP500'],
  ['NDX', 'QQQ', 'NQ', 'MNQ', 'XND', 'NAS100', 'US100', 'USTEC'],
  ['RUT', 'IWM', 'RTY', 'M2K', 'MRUT', 'US2000'],
  ['DJX', 'DIA', 'YM', 'MYM', 'US30', 'DJ30'],
  ['GLD', 'GC', 'MGC', 'XAUUSD', 'GOLD'],
  ['SLV', 'SI', 'SIL', 'XAGUSD', 'SILVER'],
  ['USO', 'CL', 'MCL', 'WTI', 'USOIL'],
];

const FUT_ROOTS = 'ES|MES|NQ|MNQ|RTY|M2K|YM|MYM|GC|MGC|SI|SIL|CL|MCL';

/**
 * Chart symbol → bare root: drops exchange prefixes ("NASDAQ:AAPL"), venue / quote suffixes ("AAPL.US", "NVDA-PERP",
 * "XAUUSD" stays) and futures month codes ("ESZ6", "ESH27", "ES 03-27", "MNQ1!").
 */
export function chartRoot(sym: string): string {
  let s = sym.trim().toUpperCase();
  s = s.replace(/^[A-Z0-9_]+:/, '');
  s = s.replace(/\s+\d{2}-\d{2}$/, '').replace(/\d!$/, '');
  s = s.replace(/(\.US|-PERP|-USD|\/USD|-USDT|\/USDT)$/, '');
  const fut = new RegExp(`^(${FUT_ROOTS})[FGHJKMNQUVXZ]\\d{1,2}$`).exec(s);
  return fut ? fut[1] : s;
}

export type LevelMatch = { mode: 'exact' | 'proxy'; scale: number } | { mode: 'none' };

/**
 * How the chain's levels map onto the chart: exact, proxy (scaled by chartPrice / spot) or not at all. `always`
 * scales onto any chart with a price (the user's choice, labelled as such).
 */
export function matchChart(chartSymbol: string | undefined, chain: { symbol: string; spot: number }, chartPrice: number | undefined, always = false): LevelMatch {
  const root = chartSymbol ? chartRoot(chartSymbol) : '';
  const opt = chain.symbol.toUpperCase();
  if (root && root.replace('.', '') === opt.replace('.', '')) return { mode: 'exact', scale: 1 };
  const fam = FAMILIES.find((f) => f.includes(opt));
  const ratio = chartPrice && chartPrice > 0 && chain.spot > 0 ? chartPrice / chain.spot : undefined;
  if (ratio && ((fam && fam.includes(root)) || always)) return { mode: 'proxy', scale: ratio };
  return { mode: 'none' };
}

export interface ChartLine {
  price: number;
  color: string;
  label: string;
}

export interface LevelShow {
  walls: boolean;
  flip: boolean;
  maxPain: boolean;
  em: boolean;
}

/** extraLines rows for the chart (prices scaled for a proxy instrument; labels say so). */
export function levelLines(l: OptionLevels, m: LevelMatch, show: LevelShow): ChartLine[] {
  if (m.mode === 'none') return [];
  const k = m.scale;
  const tag = m.mode === 'proxy' ? ` (${l.symbol} scaled)` : '';
  const out: ChartLine[] = [];
  const add = (p: number | undefined, color: string, label: string) => {
    if (p !== undefined && Number.isFinite(p) && p > 0) out.push({ price: p * k, color, label: `${label}${tag}` });
  };
  if (show.walls) {
    add(l.callWall, '#26c6da', `${l.symbol} CALL WALL ${fmtK(l.callWall)}`);
    add(l.putWall, '#ff7043', `${l.symbol} PUT WALL ${fmtK(l.putWall)}`);
  }
  if (show.flip) add(l.gammaFlip, '#ffee58', `${l.symbol} GAMMA FLIP ${fmtK(l.gammaFlip)}`);
  if (show.maxPain) add(l.maxPain, '#ba68c8', `${l.symbol} MAX PAIN ${fmtK(l.maxPain)}`);
  if (show.em) {
    add(l.emUp, '#90a4ae', `${l.symbol} +1σ EXP MOVE`);
    add(l.emDn, '#90a4ae', `${l.symbol} −1σ EXP MOVE`);
  }
  return out;
}

const fmtK = (x: number | undefined) => (x === undefined ? '' : Number.isInteger(x) ? String(x) : x.toFixed(2));
