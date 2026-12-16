/**
 * US listed options chains for the Option tab, from Nasdaq's public quote API (delayed quotes, every US exchange's
 * composite "oprac" feed; verified Dec 2026 for SPY, QQQ, AAPL, TSLA):
 *   GET api.nasdaq.com/api/quote/<SYM>/option-chain?assetclass=stocks|etf&limit=10000&fromdate=&todate=&money=all…
 *     data.lastTrade "LAST TRADE: $688.535 (AS OF DEC 15, 2026 3:49 PM ET)"
 *     data.table.rows[]: a header row per expiry {expirygroup:"December 18, 2026"} then one row per strike
 *       {strike, c_Bid, c_Ask, c_Last, c_Volume, c_Openinterest, p_…, drillDownURL "/…/spy---261218c00550000"}
 *       ("--" = none; numbers may carry thousands separators).
 *   GET api.nasdaq.com/api/quote/<SYM>/historical?assetclass=…&fromdate=&todate=&limit=800
 *     data.tradesTable.rows[]: {date "12/14/2026", open, high, low, close "697.43" (may start with "$"), volume}
 * Nasdaq answers browser-like requests only, so the page reaches it through the desktop main process / web server
 * (electron/openbb.cjs nasdaqOptionChain / nasdaqHistory) or the dev proxy /nasdaqcal.
 * Nasdaq gives no usable IVs: they are solved here from the bid/ask mid (else the last trade) with r and q.
 * Index options (SPX, NDX, RUT) are not on this API — the Cboe feed has them.
 *
 * More real-data feeds (electron/optionsFeeds.cjs, via trademaxDesktop.optionsFeed):
 *   Cboe  delayed_quotes/options/<SYM|_IDX>.json {data:{current_price, last_trade_time, options:[{option, bid, ask,
 *         iv, open_interest, volume, last_trade_price, …}]}} — stocks, ETFs and SPX/NDX/RUT/XSP index options.
 *   Yahoo v7 options, one expiry per call, re-packed as {quote:{regularMarketPrice, regularMarketTime}, chains:[{
 *         expirationDate, calls:[{contractSymbol, strike, bid, ask, lastPrice, volume, openInterest}], puts}]}.
 * 'auto' tries Cboe, then Nasdaq, then Yahoo.
 */
import { easternToUtc } from '../feeds/vendors/common';
import type { OptionQuote } from '../analysis/options';
import { bsm, impliedVol, yearsBetween, type FullGreeks, type Right } from './pricing';

export interface UsContract {
  /** OCC symbol, e.g. "SPY   261218C00550000" without padding: "SPY261218C00550000". */
  occ: string;
  right: Right;
  strike: number;
  /** Expiry instant: 16:00 New York on the expiration date, ms. */
  expiry: number;
  /** "YYYY-MM-DD". */
  expDate: string;
  bid?: number;
  ask?: number;
  last?: number;
  /** Mid of a two-sided quote, else the last trade, else 0. */
  mark: number;
  volume: number;
  oi: number;
  /** Solved implied vol (fraction); undefined when the quote is not usable. */
  iv?: number;
  /** Smoothed IV at this strike: median-filtered OTM smile of the expiry (robust to one bad quote). */
  ivs?: number;
  /**
   * Fair value: BSM at the smoothed IV, clamped inside [bid, ask] when two-sided — the "theo" mid that strategy
   * pricing uses, so one stale or wide quote does not fake an edge. Falls back to the mark.
   */
  fair?: number;
  greeks?: FullGreeks;
}

export type OptionsSource = 'auto' | 'cboe' | 'nasdaq' | 'yahoo' | 'tradier' | 'polygon' | 'alpaca' | 'schwab' | 'tastytrade';
export type FeedSource = Exclude<OptionsSource, 'auto'>;
/** Feeds that need the user's own key (stored in the main process) and can be real-time. */
export const KEYED_SOURCES: ReadonlySet<FeedSource> = new Set(['tradier', 'polygon', 'alpaca', 'schwab', 'tastytrade']);
export const OPTIONS_SOURCES: ReadonlyArray<{ id: OptionsSource; label: string; note: string }> = [
  { id: 'auto', label: 'Auto (Cboe → Nasdaq → Yahoo)', note: 'First feed that answers' },
  { id: 'cboe', label: 'Cboe delayed', note: 'Stocks, ETFs and SPX / NDX / RUT / XSP index options; 15-min delayed' },
  { id: 'nasdaq', label: 'Nasdaq delayed', note: 'Stocks and ETFs (OPRA composite); delayed' },
  { id: 'yahoo', label: 'Yahoo Finance', note: 'Stocks, ETFs and indices; delayed, one call per expiry' },
  { id: 'tradier', label: 'Tradier — real-time (your token)', note: 'Real-time with a Tradier brokerage account (free to open); sandbox token = delayed. Stocks, ETFs, SPX/NDX/RUT' },
  { id: 'polygon', label: 'Polygon / Massive — real-time (your key)', note: 'Real-time on the Options Advanced plan, 15-min delayed on Starter. Stocks, ETFs, indices' },
  { id: 'schwab', label: 'Schwab — real-time (your Schwab account)', note: 'Free Trader API for Schwab clients: real-time chains. App key + secret from developer.schwab.com, one browser sign-in every 7 days. Stocks, ETFs, SPX/NDX/RUT' },
  { id: 'tastytrade', label: 'tastytrade — real-time (your account)', note: 'Free open API for tastytrade account holders: real-time quotes. OAuth client secret + personal refresh token. Stocks, ETFs, indices; history from Cboe' },
  { id: 'alpaca', label: 'Alpaca — OPRA real-time (your keys)', note: 'Real-time OPRA with the Algo Trader Plus data plan, else the free indicative feed. Stocks and ETFs only' },
];

/** Cash-settled indices with listed options (the Cboe and Yahoo feeds carry them; Nasdaq does not). */
export const INDEX_SYMBOLS = new Set(['SPX', 'NDX', 'RUT', 'XSP', 'DJX', 'OEX', 'XEO', 'MRUT', 'XND']);
/** Index roots settled on the opening print (AM, monthly); the P/W roots and XSP settle on the close. */
const AM_ROOTS = new Set(['SPX', 'NDX', 'RUT', 'DJX', 'MRUT', 'XND']);

export interface UsChain {
  symbol: string;
  assetclass: string;
  /** Feed the chain came from. */
  source?: FeedSource;
  /** True when the feed reports real-time quotes (keyed feeds on a real-time plan). */
  realtime?: boolean;
  /** Feed note, e.g. "Polygon (15-min delayed on this plan)". */
  feedNote?: string;
  spot: number;
  /** Quote time (from Nasdaq's "AS OF …"), ms; falls back to the fetch time. */
  asOf: number;
  fetchedAt: number;
  /** Expiration dates present, ascending "YYYY-MM-DD". */
  expiries: string[];
  contracts: UsContract[];
  /** Rate and dividend yield the IVs / Greeks were computed with. */
  r: number;
  q: number;
}

export interface Bar {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const MONTHS: Record<string, number> = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

/** "1,234.50" / "$12.30" / "--" → number | undefined. */
export function num(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const s = v.replace(/[$,%\s]/g, '');
  if (!s || s === '--' || s === 'N/A') return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
export const isoDate = (y: number, m: number, d: number) => `${y}-${pad2(m)}-${pad2(d)}`;

/** "December 18, 2026" → "2026-12-18". */
export function parseGroupDate(s: string): string | undefined {
  const m = /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(s.trim());
  if (!m) return undefined;
  const mo = MONTHS[m[1].slice(0, 3).toUpperCase()];
  return mo ? isoDate(Number(m[3]), mo, Number(m[2])) : undefined;
}

/** Spot and quote time from "LAST TRADE: $688.535 (AS OF DEC 15, 2026 3:49 PM ET)". */
export function parseLastTrade(s: string | undefined | null): { spot?: number; asOf?: number } {
  if (!s) return {};
  const p = /\$\s*([\d,]+(?:\.\d+)?)/.exec(s);
  const spot = p ? num(p[1]) : undefined;
  const t = /AS OF\s+([A-Z]{3})\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(s);
  let asOf: number | undefined;
  if (t) {
    const mo = MONTHS[t[1].toUpperCase()];
    let h = Number(t[4]) % 12;
    if (/pm/i.test(t[6])) h += 12;
    if (mo) asOf = easternToUtc(Number(t[3]), mo, Number(t[2]), h, Number(t[5]), 0);
  }
  return { spot, asOf };
}

export function occSymbol(root: string, expDate: string, right: Right, strike: number): string {
  const [y, m, d] = expDate.split('-');
  return `${root.toUpperCase()}${y.slice(2)}${m}${d}${right === 'call' ? 'C' : 'P'}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}

export function expiryInstant(expDate: string, amSettled = false): number {
  const [y, m, d] = expDate.split('-').map(Number);
  return amSettled ? easternToUtc(y, m, d, 9, 30, 0) : easternToUtc(y, m, d, 16, 0, 0);
}

const OCC_RE = /^([A-Z0-9]+?)(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;

/** Roots that belong to `symbol`'s standard chain (adjusted roots such as "B1SPY" or "SPXO" are skipped). */
function rootsFor(symbol: string): Set<string> {
  const s = symbol.replace('.', '');
  return INDEX_SYMBOLS.has(s) ? new Set([s, `${s}W`, `${s}P`]) : new Set([s]);
}

/**
 * Contracts from (root, OCC) rows. When an index has an AM- and a PM-settled series on the same date (3rd-Friday
 * SPX vs SPXW) only the PM series is kept, so each (expiry, strike, right) is unique.
 */
function assemble(symbol: string, rows: Array<{ occ: string; bid?: number; ask?: number; last?: number; volume: number; oi: number }>): { contracts: UsContract[]; expiries: string[] } {
  const roots = rootsFor(symbol);
  const parsed: Array<UsContract & { am: boolean }> = [];
  for (const r of rows) {
    const m = OCC_RE.exec(r.occ);
    if (!m || !roots.has(m[1])) continue;
    const expDate = `20${m[2]}-${m[3]}-${m[4]}`;
    const strike = Number(m[6]) / 1000;
    if (!(strike > 0)) continue;
    const am = AM_ROOTS.has(m[1]);
    const bid = r.bid !== undefined && r.ask !== undefined && r.ask > 0 ? r.bid : undefined;
    const ask = r.ask !== undefined && r.ask > 0 ? r.ask : undefined;
    if (bid === undefined && ask === undefined && r.last === undefined && !r.oi) continue;
    parsed.push({ occ: r.occ, right: m[5] === 'C' ? 'call' : 'put', strike, expDate, expiry: expiryInstant(expDate, am), bid, ask, last: r.last, mark: markOf(bid, ask, r.last), volume: r.volume, oi: r.oi, am });
  }
  const pmDates = new Set(parsed.filter((c) => !c.am).map((c) => c.expDate));
  const contracts = parsed.filter((c) => !(c.am && pmDates.has(c.expDate))).map(({ am: _am, ...c }) => c);
  const expiries = [...new Set(contracts.map((c) => c.expDate))].sort();
  return { contracts, expiries };
}

/** "2026-12-15T16:14:59" (New York) → ms. */
function parseEtStamp(s: unknown): number | undefined {
  const m = typeof s === 'string' ? /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/.exec(s) : null;
  return m ? easternToUtc(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]) : undefined;
}

/** Cboe delayed_quotes/options JSON text → chain (IVs solved later by enrichChain, like every feed). */
export function parseCboeChain(symbol: string, text: string, fetchedAt = Date.now()): UsChain {
  const j = JSON.parse(text) as { data?: { current_price?: number; close?: number; last_trade_time?: string; security_type?: string; options?: Array<Record<string, unknown>> } };
  const d = j.data;
  if (!d || !Array.isArray(d.options)) throw new Error(`Cboe has no option chain for ${symbol}`);
  const sym = symbol.toUpperCase();
  const { contracts, expiries } = assemble(
    sym,
    d.options.map((o) => {
      const volume = num(o.volume) ?? 0;
      const lastPx = num(o.last_trade_price);
      return { occ: String(o.option ?? ''), bid: num(o.bid), ask: num(o.ask), last: lastPx !== undefined && lastPx > 0 ? lastPx : undefined, volume, oi: num(o.open_interest) ?? 0 };
    }),
  );
  const spot = num(d.current_price) || num(d.close) || 0;
  return { symbol: sym, assetclass: d.security_type === 'index' ? 'index' : INDEX_SYMBOLS.has(sym) ? 'index' : 'stocks', source: 'cboe', spot, asOf: parseEtStamp(d.last_trade_time) ?? fetchedAt, fetchedAt, expiries, contracts, r: 0, q: 0 };
}

/** Re-packed Yahoo options JSON text (see the header) → chain. */
export function parseYahooChain(symbol: string, text: string, fetchedAt = Date.now()): UsChain {
  const j = JSON.parse(text) as { quote?: { regularMarketPrice?: number; regularMarketTime?: number; quoteType?: string }; chains?: Array<{ calls?: Array<Record<string, unknown>>; puts?: Array<Record<string, unknown>> }> };
  const rows: Array<{ occ: string; bid?: number; ask?: number; last?: number; volume: number; oi: number }> = [];
  for (const ch of j.chains ?? [])
    for (const o of [...(ch.calls ?? []), ...(ch.puts ?? [])]) {
      const lastPx = num(o.lastPrice);
      rows.push({ occ: String(o.contractSymbol ?? ''), bid: num(o.bid), ask: num(o.ask), last: lastPx !== undefined && lastPx > 0 ? lastPx : undefined, volume: num(o.volume) ?? 0, oi: num(o.openInterest) ?? 0 });
    }
  const sym = symbol.toUpperCase();
  const { contracts, expiries } = assemble(sym, rows);
  const t = num(j.quote?.regularMarketTime);
  return { symbol: sym, assetclass: j.quote?.quoteType === 'INDEX' || INDEX_SYMBOLS.has(sym) ? 'index' : j.quote?.quoteType === 'ETF' ? 'etf' : 'stocks', source: 'yahoo', spot: num(j.quote?.regularMarketPrice) ?? 0, asOf: t ? t * 1000 : fetchedAt, fetchedAt, expiries, contracts, r: 0, q: 0 };
}

/** Keyed feeds' common shape {spot, asOf, realtime, note, rows:[{occ, bid, ask, last, volume, oi}]} → chain. */
export function parseKeyedChain(symbol: string, source: FeedSource, text: string, fetchedAt = Date.now()): UsChain {
  const j = JSON.parse(text) as { spot?: number; asOf?: number; realtime?: boolean; note?: string; rows?: Array<Record<string, unknown>> };
  const sym = symbol.toUpperCase();
  const { contracts, expiries } = assemble(
    sym,
    (j.rows ?? []).map((r) => ({ occ: String(r.occ ?? ''), bid: num(r.bid), ask: num(r.ask), last: num(r.last), volume: num(r.volume) ?? 0, oi: num(r.oi) ?? 0 })),
  );
  const asOf = num(j.asOf);
  return { symbol: sym, assetclass: INDEX_SYMBOLS.has(sym) ? 'index' : 'stocks', source, realtime: !!j.realtime, feedNote: j.note, spot: num(j.spot) ?? 0, asOf: asOf && asOf > 0 ? asOf : fetchedAt, fetchedAt, expiries, contracts, r: 0, q: 0 };
}

/** Cboe charts/historical JSON → daily bars (index rows carry open 0: the close stands in). */
export function parseCboeHistory(text: string): Bar[] {
  const j = JSON.parse(text) as { data?: Array<Record<string, unknown>> };
  const out: Bar[] = [];
  for (const r of j.data ?? []) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(r.date ?? ''));
    const close = num(r.close);
    if (!m || !(close! > 0)) continue;
    const pos = (v: unknown) => {
      const n = num(v);
      return n !== undefined && n > 0 ? n : close!;
    };
    out.push({ t: Date.UTC(+m[1], +m[2] - 1, +m[3]), open: pos(r.open), high: pos(r.high), low: pos(r.low), close: close!, volume: num(r.volume) ?? 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Yahoo v8 chart JSON → daily bars. */
export function parseYahooHistory(text: string): Bar[] {
  const j = JSON.parse(text) as { chart?: { result?: Array<{ timestamp?: number[]; indicators?: { quote?: Array<Record<string, Array<number | null>>> } }> } };
  const r = j.chart?.result?.[0];
  const q = r?.indicators?.quote?.[0] ?? {};
  const out: Bar[] = [];
  (r?.timestamp ?? []).forEach((ts, i) => {
    const close = q.close?.[i];
    if (!(typeof close === 'number' && close > 0)) return;
    const d = new Date(ts * 1000);
    const v = (a?: Array<number | null>) => (typeof a?.[i] === 'number' && a[i]! > 0 ? a[i]! : close);
    out.push({ t: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()), open: v(q.open), high: v(q.high), low: v(q.low), close, volume: q.volume?.[i] ?? 0 });
  });
  return out.sort((a, b) => a.t - b.t);
}

interface NasdaqRow {
  expirygroup?: string | null;
  strike?: string | number | null;
  [k: string]: unknown;
}

function markOf(bid?: number, ask?: number, last?: number): number {
  if (bid !== undefined && ask !== undefined && ask >= bid && ask > 0) return (bid + ask) / 2;
  if (ask !== undefined && ask > 0 && bid === undefined) return ask / 2;
  return last ?? 0;
}

/** Nasdaq option-chain JSON text → contracts (no IVs yet; see enrichChain). */
export function parseNasdaqChain(symbol: string, text: string, assetclass = 'stocks', fetchedAt = Date.now()): UsChain {
  const j = JSON.parse(text) as { data?: { lastTrade?: string; table?: { rows?: NasdaqRow[] } } | null; status?: { bCodeMessage?: Array<{ errorMessage?: string }> | null } };
  if (!j.data) throw new Error(j.status?.bCodeMessage?.[0]?.errorMessage || `no option chain for ${symbol}`);
  const { spot, asOf } = parseLastTrade(j.data.lastTrade);
  const rows = j.data.table?.rows ?? [];
  const contracts: UsContract[] = [];
  const expiries: string[] = [];
  let cur: string | undefined;
  for (const r of rows) {
    if (r.expirygroup) {
      cur = parseGroupDate(String(r.expirygroup));
      if (cur && !expiries.includes(cur)) expiries.push(cur);
      continue;
    }
    const strike = num(r.strike);
    if (!cur || !(strike! > 0)) continue;
    const expiry = expiryInstant(cur);
    for (const right of ['call', 'put'] as const) {
      const p = right === 'call' ? 'c_' : 'p_';
      const bid = num(r[`${p}Bid`]);
      const ask = num(r[`${p}Ask`]);
      const last = num(r[`${p}Last`]);
      const volume = num(r[`${p}Volume`]) ?? 0;
      const oi = num(r[`${p}Openinterest`]) ?? 0;
      if (bid === undefined && ask === undefined && last === undefined && !oi) continue;
      contracts.push({ occ: occSymbol(symbol, cur, right, strike!), right, strike: strike!, expiry, expDate: cur, bid, ask, last, mark: markOf(bid, ask, last), volume, oi });
    }
  }
  expiries.sort();
  return { symbol: symbol.toUpperCase(), assetclass, spot: spot ?? 0, asOf: asOf ?? fetchedAt, fetchedAt, expiries, contracts, r: 0, q: 0 };
}

/** Bid-ask spread as a fraction of the mid (Infinity without a two-sided quote). */
export function spreadPct(c: UsContract): number {
  if (c.bid === undefined || c.ask === undefined || !(c.ask > 0) || c.ask < c.bid) return Infinity;
  const mid = (c.bid + c.ask) / 2;
  return mid > 0 ? (c.ask - c.bid) / mid : Infinity;
}

/**
 * Solves each contract's IV from its mark (European BSM, the quoting convention) and fills its Greeks at the
 * chain's spot, with rate r and dividend yield q. Quotes with a spread wider than 60 % of the mid fall back to
 * the last trade when it printed today (volume > 0), else get no IV.
 */
export function enrichChain(chain: UsChain, r: number, q: number, now = chain.asOf): UsChain {
  const S = chain.spot;
  for (const c of chain.contracts) {
    const T = yearsBetween(now, c.expiry);
    let px = c.mark;
    if (spreadPct(c) > 0.6) px = c.volume > 0 && c.last ? c.last : 0;
    c.iv = px > 0 && S > 0 ? impliedVol(px, { right: c.right, S, K: c.strike, T, r, q }) : undefined;
    if (c.iv !== undefined && (c.iv < 0.01 || c.iv > 4)) c.iv = undefined;
    c.greeks = c.iv !== undefined ? bsm({ right: c.right, S, K: c.strike, T, sigma: c.iv, r, q }) : undefined;
  }
  chain.r = r;
  chain.q = q;
  smoothChain(chain, now);
  return chain;
}

/** Fills `ivs` and `fair` on every contract (see UsContract). */
export function smoothChain(chain: UsChain, now = chain.asOf): void {
  const S = chain.spot;
  const byExp = new Map<string, UsContract[]>();
  for (const c of chain.contracts) {
    const a = byExp.get(c.expDate);
    if (a) a.push(c);
    else byExp.set(c.expDate, [c]);
  }
  for (const cs of byExp.values()) {
    // One IV per strike: the OTM side (puts below spot, calls above), else whichever side has one.
    const per = new Map<number, number>();
    for (const c of cs) {
      if (c.iv === undefined) continue;
      const otm = c.right === 'put' ? c.strike <= S : c.strike >= S;
      if (otm || !per.has(c.strike)) per.set(c.strike, c.iv);
    }
    const pts = [...per.entries()].sort((a, b) => a[0] - b[0]);
    const ks = pts.map((p) => p[0]);
    const sm = pts.map((_, i) => {
      const w = pts.slice(Math.max(0, i - 2), i + 3).map((p) => p[1]).sort((a, b) => a - b);
      return w[w.length >> 1];
    });
    const at = (K: number): number | undefined => {
      if (!ks.length) return undefined;
      if (K <= ks[0]) return sm[0];
      if (K >= ks[ks.length - 1]) return sm[sm.length - 1];
      let i = 1;
      while (ks[i] < K) i++;
      const w = (K - ks[i - 1]) / (ks[i] - ks[i - 1] || 1);
      return sm[i - 1] + w * (sm[i] - sm[i - 1]);
    };
    for (const c of cs) {
      c.ivs = at(c.strike);
      if (c.ivs === undefined) {
        c.fair = c.mark;
        continue;
      }
      const theo = bsm({ right: c.right, S, K: c.strike, T: yearsBetween(now, c.expiry), sigma: c.ivs, r: chain.r, q: chain.q }).price;
      const lo = c.bid ?? 0;
      const hi = c.ask ?? Infinity;
      c.fair = c.bid !== undefined && c.ask !== undefined && c.ask >= c.bid ? Math.min(hi, Math.max(lo, theo)) : c.mark > 0 ? c.mark : theo;
    }
  }
}

/** Contracts of one expiry, by strike. */
export function ofExpiry(chain: UsChain, expDate: string, right?: Right): UsContract[] {
  return chain.contracts.filter((c) => c.expDate === expDate && (!right || c.right === right)).sort((a, b) => a.strike - b.strike);
}

/** Strikes of one expiry (ascending, unique). */
export function strikesOf(chain: UsChain, expDate: string): number[] {
  return [...new Set(ofExpiry(chain, expDate).map((c) => c.strike))].sort((a, b) => a - b);
}

export function contractAt(chain: UsChain, expDate: string, right: Right, strike: number): UsContract | undefined {
  return chain.contracts.find((c) => c.expDate === expDate && c.right === right && Math.abs(c.strike - strike) < 1e-6);
}

/** Calendar days from `now` to the expiry date's close. */
export function dteOf(expDate: string, now: number): number {
  return Math.max(0, (expiryInstant(expDate) - now) / 86_400_000);
}

/**
 * The Deribit-shaped quotes the shared GEX / max-pain code (src/analysis/options.ts) expects. GEX needs an IV, so
 * contracts without one are left out unless `all` (max pain and open interest use every contract's OI).
 */
export function toOptionQuotes(chain: UsChain, all = false): OptionQuote[] {
  const out: OptionQuote[] = [];
  for (const c of chain.contracts) {
    if (c.iv === undefined && !all) continue;
    out.push({ instrument: c.occ, type: c.right, strike: c.strike, expiry: c.expiry, oi: c.oi, multiplier: 100, iv: c.iv ?? 0, underlying: chain.spot, markBtc: chain.spot ? c.mark / chain.spot : 0, markUsd: c.mark, volume: c.volume });
  }
  return out;
}

/** Nasdaq historical JSON text → daily bars, oldest first. */
export function parseNasdaqHistory(text: string): Bar[] {
  const j = JSON.parse(text) as { data?: { tradesTable?: { rows?: Array<Record<string, string>> } } | null };
  const rows = j.data?.tradesTable?.rows ?? [];
  const out: Bar[] = [];
  for (const r of rows) {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(r.date ?? ''));
    const close = num(r.close);
    if (!m || !(close! > 0)) continue;
    out.push({ t: Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])), open: num(r.open) ?? close!, high: num(r.high) ?? close!, low: num(r.low) ?? close!, close: close!, volume: num(r.volume) ?? 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

// ── Fetching ───────────────────────────────────────────────────────────────────

interface NasdaqDesktop {
  nasdaqOptions?: (s: string, from: string, to: string) => Promise<{ assetclass: string; body: string }>;
  nasdaqHistory?: (s: string, from: string, to: string) => Promise<{ assetclass: string; body: string }>;
  optionsFeed?: (source: FeedSource, kind: 'chain' | 'history', s: string, from: string, to: string) => Promise<{ source: string; body: string }>;
}

const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
const desktop = () => (globalThis as unknown as { trademaxDesktop?: NasdaqDesktop }).trademaxDesktop;

async function viaDevProxy(path: (ac: string) => string, f: typeof fetch): Promise<{ assetclass: string; body: string }> {
  for (const ac of ['stocks', 'etf']) {
    const r = await f(`/nasdaqcal${path(ac)}`);
    const body = await r.text();
    if (!r.ok || /^\s*</.test(body)) throw new Error(`options data unavailable here (HTTP ${r.status}) — use the desktop app or the TradeMax web server`);
    if (!/"data"\s*:\s*null/.test(body.slice(0, 200))) return { assetclass: ac, body };
  }
  throw new Error('symbol not found on Nasdaq (stocks / ETFs with listed options only)');
}

export const TICKER_RE = /^[A-Z][A-Z.]{0,5}$/;

/** Chain for `symbol` with expirations up to `days` calendar days ahead, IVs and Greeks solved with r / q. */
export async function fetchUsChain(
  symbol: string,
  o: { days?: number; r: number; q: number; source?: OptionsSource; fetch?: typeof fetch; now?: number },
): Promise<UsChain> {
  const sym = symbol.trim().toUpperCase().replace(/^[_^$]/, '');
  if (!TICKER_RE.test(sym)) throw new Error('enter a US ticker with listed options (e.g. SPY, AAPL, SPX)');
  const now = o.now ?? Date.now();
  const from = ymd(now - 86_400_000);
  const to = ymd(now + (o.days ?? 120) * 86_400_000);
  const d = desktop();
  const order: FeedSource[] =
    !o.source || o.source === 'auto' ? (INDEX_SYMBOLS.has(sym) ? ['cboe', 'yahoo'] : ['cboe', 'nasdaq', 'yahoo']) : [o.source];
  const errors: string[] = [];
  for (const src of order) {
    try {
      let chain: UsChain;
      if (src === 'nasdaq') {
        if (INDEX_SYMBOLS.has(sym)) throw new Error('Nasdaq carries no index options — pick Cboe or Yahoo');
        const got = d?.nasdaqOptions
          ? await d.nasdaqOptions(sym, from, to)
          : await viaDevProxy((ac) => `/api/quote/${sym}/option-chain?assetclass=${ac}&limit=10000&fromdate=${from}&todate=${to}&excode=oprac&callput=callput&money=all&type=all`, o.fetch ?? fetch);
        chain = parseNasdaqChain(sym, got.body, got.assetclass, now);
        chain.source = 'nasdaq';
      } else {
        if (!d?.optionsFeed) throw new Error(`${src} needs the desktop app or the TradeMax web server`);
        const got = await d.optionsFeed(src, 'chain', sym, from, to);
        chain = src === 'cboe' ? parseCboeChain(sym, got.body, now) : src === 'yahoo' ? parseYahooChain(sym, got.body, now) : parseKeyedChain(sym, src, got.body, now);
      }
      return finishChain(chain, sym, now, to, o.r, o.q);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // One feed picked: its own message; Auto: every feed's, prefixed.
      errors.push(order.length === 1 ? msg : `${src}: ${msg.replace(new RegExp(`^${src}:\\s*`, 'i'), '')}`);
    }
  }
  throw new Error(errors.join(' · '));
}

/** Window to [now, to], drop expired series, check, enrich. */
export function finishChain(chain: UsChain, sym: string, now: number, to: string, r: number, q: number): UsChain {
  const toMs = Date.parse(`${to}T23:59:59Z`);
  // Drop expiries already past (feeds still list today's after the close) and those past the window.
  chain.contracts = chain.contracts.filter((c) => c.expiry > now - 60_000 && c.expiry <= toMs + 86_400_000);
  chain.expiries = [...new Set(chain.contracts.map((c) => c.expDate))].sort();
  if (!chain.spot) throw new Error(`no last price for ${sym}`);
  if (!chain.contracts.length) throw new Error(`no listed options for ${sym}`);
  return enrichChain(chain, r, q, Math.max(now, chain.asOf));
}

/** About 400 days of daily bars for realized volatility (Cboe first for indices, then Nasdaq, then Yahoo). */
export async function fetchUsHistory(symbol: string, o: { fetch?: typeof fetch; now?: number; source?: OptionsSource } = {}): Promise<Bar[]> {
  const sym = symbol.trim().toUpperCase().replace(/^[_^$]/, '');
  const now = o.now ?? Date.now();
  const from = ymd(now - 400 * 86_400_000);
  const to = ymd(now);
  const d = desktop();
  const pref = o.source && o.source !== 'auto' ? [o.source] : [];
  const order = [...new Set([...pref, ...(INDEX_SYMBOLS.has(sym) ? ['cboe', 'yahoo'] : ['nasdaq', 'cboe', 'yahoo'])])] as FeedSource[];
  const errors: string[] = [];
  for (const src of order) {
    try {
      let bars: Bar[];
      if (src === 'nasdaq') {
        if (INDEX_SYMBOLS.has(sym)) continue;
        const got = d?.nasdaqHistory ? await d.nasdaqHistory(sym, from, to) : await viaDevProxy((ac) => `/api/quote/${sym}/historical?assetclass=${ac}&fromdate=${from}&todate=${to}&limit=800`, o.fetch ?? fetch);
        bars = parseNasdaqHistory(got.body);
      } else {
        if (!d?.optionsFeed) continue;
        const got = await d.optionsFeed(src, 'history', sym, from, to);
        bars = src === 'yahoo' ? parseYahooHistory(got.body) : parseCboeHistory(got.body);
      }
      const cut = now - 400 * 86_400_000;
      bars = bars.filter((b) => b.t >= cut);
      if (bars.length >= 30) return bars;
      errors.push(`${src}: too little history`);
    } catch (e) {
      errors.push(`${src}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(errors.join(' · ') || `no price history for ${sym}`);
}
