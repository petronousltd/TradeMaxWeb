/**
 * Options analytics from Deribit's free public API (no key, CORS-enabled). Endpoints verified live (2026-10-29):
 *   GET /api/v2/public/get_instruments?currency=BTC&kind=option&expired=false
 *       result[]: {instrument_name, strike, option_type 'call'|'put', expiration_timestamp (ms), contract_size (1 BTC), …}
 *   GET /api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option
 *       result[]: {instrument_name, open_interest (contracts), mark_price (BTC), mark_iv (% e.g. 44.05),
 *                  underlying_price (expiry's forward/future, USD), estimated_delivery_price (index, USD), bid/ask (BTC), volume}
 * Deribit options are inverse: European options on the USD index, quoted and settled in BTC. Their USD value is the
 * Black-Scholes value on the forward (`underlying_price`) with r ≈ 0; BTC price = USD value ÷ underlying.
 *
 * Stock / ETF / index chains (yfinance via the OpenBB sidecar, `obb.derivatives.options.chains`; verified for SPY,
 * 10,285 contracts, Nov 2026) are mapped to the same shape: parseObbChain / fetchStockOptionChain below.
 */
import { easternToUtc } from '../feeds/vendors/common';

export const DERIBIT_API = 'https://www.deribit.com/api/v2/public';
const YEAR_MS = 365 * 24 * 3_600_000;

export type OptionType = 'call' | 'put';

// ── Black-Scholes ────────────────────────────────────────────────────────────

/** Standard normal pdf φ(x) = e^(−x²/2) / √(2π). */
export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

/** Standard normal cdf N(x) via the Numerical-Recipes erfc Chebyshev fit (|error| < 1.2e-7). */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const erfc =
    t *
    Math.exp(
      -z * z - 1.26551223 +
        t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 +
        t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? 1 - 0.5 * erfc : 0.5 * erfc;
}

export interface BsInput {
  type: OptionType;
  /** Underlying (spot or forward), USD. */
  S: number;
  K: number;
  /** Years to expiry. */
  T: number;
  /** Volatility as a fraction (0.2 = 20%). */
  sigma: number;
  /** Continuously compounded risk-free rate. Default 0. */
  r?: number;
  /** Continuous dividend / carry yield. Default 0. */
  q?: number;
}

export interface Greeks {
  price: number;
  /** ∂V/∂S. */
  delta: number;
  /** ∂²V/∂S². */
  gamma: number;
  /** ∂V/∂σ per 1 vol point (σ + 0.01). */
  vega: number;
  /** ∂V/∂t per calendar day (negative = decay). */
  theta: number;
}

/**
 * Black-Scholes-Merton: d1 = [ln(S/K) + (r − q + σ²/2)T] / σ√T, d2 = d1 − σ√T
 *   call = S e^(−qT) N(d1) − K e^(−rT) N(d2), put = K e^(−rT) N(−d2) − S e^(−qT) N(−d1)
 *   Δc = e^(−qT) N(d1), Δp = Δc − e^(−qT), Γ = e^(−qT) φ(d1) / (Sσ√T), vega = S e^(−qT) φ(d1) √T
 *   Θ = −S e^(−qT) φ(d1) σ / (2√T) ∓ rK e^(−rT) N(±d2) ± qS e^(−qT) N(±d1)  (÷365 for per day)
 * At T ≤ 0 or σ ≤ 0 returns intrinsic value with a step delta and zero gamma/vega/theta.
 */
export function blackScholes(o: BsInput): Greeks {
  const { type, S, K, T, sigma } = o;
  const r = o.r ?? 0;
  const q = o.q ?? 0;
  const call = type === 'call';
  if (!(T > 0) || !(sigma > 0)) {
    const intrinsic = Math.max(0, call ? S - K : K - S);
    const delta = call ? (S > K ? 1 : 0) : S < K ? -1 : 0;
    return { price: intrinsic, delta, gamma: 0, vega: 0, theta: 0 };
  }
  const sqT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqT);
  const d2 = d1 - sigma * sqT;
  const dq = Math.exp(-q * T);
  const dr = Math.exp(-r * T);
  const pdf = normPdf(d1);
  const price = call ? S * dq * normCdf(d1) - K * dr * normCdf(d2) : K * dr * normCdf(-d2) - S * dq * normCdf(-d1);
  const delta = call ? dq * normCdf(d1) : dq * (normCdf(d1) - 1);
  const gamma = (dq * pdf) / (S * sigma * sqT);
  const vega = S * dq * pdf * sqT;
  const decay = (-S * dq * pdf * sigma) / (2 * sqT);
  const thetaYear = call
    ? decay - r * K * dr * normCdf(d2) + q * S * dq * normCdf(d1)
    : decay + r * K * dr * normCdf(-d2) - q * S * dq * normCdf(-d1);
  return { price, delta, gamma, vega: vega / 100, theta: thetaYear / 365 };
}

// ── Deribit data ─────────────────────────────────────────────────────────────

export interface OptionQuote {
  instrument: string;
  type: OptionType;
  strike: number;
  /** Expiry, ms since epoch (08:00 UTC on Deribit). */
  expiry: number;
  /** Open interest in contracts (1 contract = `multiplier` coins). */
  oi: number;
  multiplier: number;
  /** Mark implied vol as a fraction. */
  iv: number;
  /** Forward/future for this expiry, USD. */
  underlying: number;
  markBtc: number;
  markUsd: number;
  bidBtc?: number;
  askBtc?: number;
  volume: number;
}

export interface OptionChainData {
  currency: string;
  at: number;
  /** Index price (estimated_delivery_price), USD. */
  spot: number;
  options: OptionQuote[];
}

export interface RawDeribitInstrument {
  instrument_name: string;
  strike: number;
  option_type: OptionType;
  expiration_timestamp: number;
  contract_size: number;
}

export interface RawDeribitSummary {
  instrument_name: string;
  open_interest: number;
  mark_price: number;
  mark_iv: number;
  underlying_price: number;
  estimated_delivery_price: number;
  bid_price: number | null;
  ask_price: number | null;
  volume: number | null;
}

const MONTHS: Record<string, number> = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

/** Parses "BTC-27NOV26-73000-P" → {expiry 08:00 UTC, strike, type}; undefined for non-option names. */
export function parseInstrumentName(name: string): { expiry: number; strike: number; type: OptionType } | undefined {
  const m = /^[A-Z_]+-(\d{1,2})([A-Z]{3})(\d{2})-([\dd.]+)-([CP])$/.exec(name);
  if (!m || MONTHS[m[2]] === undefined) return undefined;
  return {
    expiry: Date.UTC(2000 + Number(m[3]), MONTHS[m[2]], Number(m[1]), 8),
    strike: Number(m[4].replace('d', '.')),
    type: m[5] === 'C' ? 'call' : 'put',
  };
}

/** Joins book summaries with instrument metadata (falls back to parsing the name). Drops rows without a usable mark IV. */
export function parseChain(currency: string, summaries: RawDeribitSummary[], instruments: RawDeribitInstrument[] = [], at = Date.now()): OptionChainData {
  const meta = new Map(instruments.map((i) => [i.instrument_name, i]));
  const options: OptionQuote[] = [];
  let spot = 0;
  for (const s of summaries) {
    const m = meta.get(s.instrument_name);
    const p = m ? { expiry: m.expiration_timestamp, strike: m.strike, type: m.option_type } : parseInstrumentName(s.instrument_name);
    if (!p || !(s.mark_iv > 0) || !(s.underlying_price > 0)) continue;
    if (!spot && s.estimated_delivery_price > 0) spot = s.estimated_delivery_price;
    options.push({
      instrument: s.instrument_name,
      ...p,
      oi: s.open_interest ?? 0,
      multiplier: m?.contract_size ?? 1,
      iv: s.mark_iv / 100,
      underlying: s.underlying_price,
      markBtc: s.mark_price,
      markUsd: s.mark_price * s.underlying_price,
      bidBtc: s.bid_price ?? undefined,
      askBtc: s.ask_price ?? undefined,
      volume: s.volume ?? 0,
    });
  }
  return { currency, at, spot, options };
}

/** Fetches instruments + book summaries for `currency` (BTC, ETH, …) and returns the joined chain. */
export async function fetchOptionChain(currency = 'BTC', opts: { fetch?: typeof fetch; base?: string; signal?: AbortSignal } = {}): Promise<OptionChainData> {
  const f = opts.fetch ?? fetch;
  const base = opts.base ?? DERIBIT_API;
  const get = async <T>(path: string): Promise<T> => {
    const r = await f(`${base}${path}`, { signal: opts.signal });
    if (!r.ok) throw new Error(`${r.status} ${path.split('?')[0]}`);
    const body = (await r.json()) as { result?: T; error?: { message?: string } };
    if (!body.result) throw new Error(`deribit ${path.split('?')[0]}: ${body.error?.message ?? 'no result'}`);
    return body.result;
  };
  const [inst, sums] = await Promise.all([
    get<RawDeribitInstrument[]>(`/get_instruments?currency=${currency}&kind=option&expired=false`),
    get<RawDeribitSummary[]>(`/get_book_summary_by_currency?currency=${currency}&kind=option`),
  ]);
  return parseChain(currency, sums, inst);
}

// ── Stock / ETF / index options (yfinance through the OpenBB sidecar, electron/openbb.cjs) ──

/** One row of OpenBB `derivatives.options.chains(provider='yfinance')` (the OBBject `results`). */
export interface RawObbOption {
  underlying_symbol?: string;
  underlying_price?: number | null;
  contract_symbol?: string;
  /** "YYYY-MM-DD". */
  expiration?: string;
  strike?: number;
  option_type?: string;
  open_interest?: number | null;
  volume?: number | null;
  bid?: number | null;
  ask?: number | null;
  last_trade_price?: number | null;
  /** Fraction (0.18 = 18 %). */
  implied_volatility?: number | null;
}

/** yfinance prints junk IVs for untraded / deep in-the-money contracts (1e-5, 3+): kept only inside this band. */
export const STOCK_IV_BAND: [number, number] = [0.01, 3];

/**
 * yfinance chain rows → the Deribit-shaped chain the GEX / walls code uses. US listed options: 100 shares per
 * contract, expiry 16:00 New York on the expiration date, `underlying` = the spot price (no per-expiry forward),
 * mark = bid/ask mid (else the last trade), `markBtc` = mark in units of the underlying. Rows without a strike,
 * expiry or an IV inside STOCK_IV_BAND are dropped.
 */
export function parseObbChain(symbol: string, rows: readonly RawObbOption[], at = Date.now()): OptionChainData {
  const options: OptionQuote[] = [];
  let spot = 0;
  for (const r of rows) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(r.expiration ?? ''));
    const type: OptionType | undefined = r.option_type === 'call' ? 'call' : r.option_type === 'put' ? 'put' : undefined;
    const S = Number(r.underlying_price);
    const iv = Number(r.implied_volatility);
    const strike = Number(r.strike);
    if (!m || !type || !(strike > 0) || !(S > 0) || !(iv >= STOCK_IV_BAND[0] && iv <= STOCK_IV_BAND[1])) continue;
    if (!spot) spot = S;
    const bid = Number(r.bid) > 0 ? Number(r.bid) : undefined;
    const ask = Number(r.ask) > 0 ? Number(r.ask) : undefined;
    const mark = bid !== undefined && ask !== undefined ? (bid + ask) / 2 : Number(r.last_trade_price) > 0 ? Number(r.last_trade_price) : 0;
    options.push({
      instrument: r.contract_symbol || `${symbol}-${m[0]}-${strike}-${type === 'call' ? 'C' : 'P'}`,
      type,
      strike,
      expiry: easternToUtc(Number(m[1]), Number(m[2]), Number(m[3]), 16, 0, 0),
      oi: Number(r.open_interest) > 0 ? Number(r.open_interest) : 0,
      multiplier: 100,
      iv,
      underlying: S,
      markBtc: mark / S,
      markUsd: mark,
      bidBtc: bid !== undefined ? bid / S : undefined,
      askBtc: ask !== undefined ? ask / S : undefined,
      volume: Number(r.volume) > 0 ? Number(r.volume) : 0,
    });
  }
  return { currency: symbol.toUpperCase(), at, spot, options };
}

/**
 * Stock / ETF / index options chain (SPY, AAPL, ^SPX) from the OpenBB sidecar: desktop / web IPC, else the dev
 * proxy /openbb. Rejects with "OpenBB sidecar not running …" when it is not available.
 */
export async function fetchStockOptionChain(symbol: string, opts: { fetch?: typeof fetch } = {}): Promise<OptionChainData> {
  const desktop = (globalThis as unknown as { trademaxDesktop?: { openbb?: { options: (s: string) => Promise<string> } } }).trademaxDesktop;
  let text: string;
  if (desktop?.openbb) {
    try {
      text = await desktop.openbb.options(symbol);
    } catch (e) {
      throw new Error(String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  } else {
    const r = await (opts.fetch ?? fetch)(`/openbb/api/v1/derivatives/options/chains?provider=yfinance&symbol=${encodeURIComponent(symbol)}`);
    text = await r.text();
    // The dev proxy answers 500 / 502 / 504 with no JSON body when nothing listens on 127.0.0.1:6900.
    if (!r.ok) {
      let detail: unknown;
      try {
        detail = (JSON.parse(text) as { detail?: unknown }).detail;
      } catch {
        throw new Error('OpenBB sidecar not running (start openbb-api on 127.0.0.1:6900)');
      }
      throw new Error(`OpenBB HTTP ${r.status}${typeof detail === 'string' ? `: ${detail.slice(0, 160)}` : ''}`);
    }
  }
  const body = JSON.parse(text) as { results?: RawObbOption[] };
  const chain = parseObbChain(symbol, body.results ?? []);
  if (!chain.options.length) throw new Error(`no options with a usable implied vol for ${symbol}`);
  return chain;
}

/** Years to expiry, floored at 1 minute so near-expiry Greeks stay finite. */
export function yearsTo(expiry: number, now: number): number {
  return Math.max(60_000, expiry - now) / YEAR_MS;
}

/** Greeks of a chain quote at underlying `S` (default its own forward) and time `now`, r = 0. */
export function quoteGreeks(o: OptionQuote, now: number, S = o.underlying): Greeks {
  return blackScholes({ type: o.type, S, K: o.strike, T: yearsTo(o.expiry, now), sigma: o.iv });
}

// ── Chain view ───────────────────────────────────────────────────────────────

export interface StrikeRow {
  strike: number;
  call?: OptionQuote;
  put?: OptionQuote;
}

export interface ExpiryGroup {
  expiry: number;
  /** Deribit-style label, e.g. "27NOV26". */
  label: string;
  underlying: number;
  strikes: StrikeRow[];
}

/** Groups quotes by expiry (ascending) then strike (ascending), pairing the call and put at each strike. */
export function buildChain(options: OptionQuote[]): ExpiryGroup[] {
  const byExp = new Map<number, Map<number, StrikeRow>>();
  const und = new Map<number, number>();
  for (const o of options) {
    let strikes = byExp.get(o.expiry);
    if (!strikes) byExp.set(o.expiry, (strikes = new Map()));
    let row = strikes.get(o.strike);
    if (!row) strikes.set(o.strike, (row = { strike: o.strike }));
    row[o.type] = o;
    und.set(o.expiry, o.underlying);
  }
  const mon = Object.keys(MONTHS);
  return [...byExp.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([expiry, strikes]) => {
      const d = new Date(expiry);
      const label = `${d.getUTCDate()}${mon[d.getUTCMonth()]}${String(d.getUTCFullYear() % 100).padStart(2, '0')}`;
      return { expiry, label, underlying: und.get(expiry) ?? 0, strikes: [...strikes.values()].sort((a, b) => a.strike - b.strike) };
    });
}

// ── Gamma exposure ───────────────────────────────────────────────────────────

export interface GexStrike {
  strike: number;
  /** USD per 1% move, ≥ 0 under the naive assumption. */
  callGex: number;
  /** USD per 1% move, ≤ 0 under the naive assumption. */
  putGex: number;
  net: number;
}

export interface GexResult {
  spot: number;
  byStrike: GexStrike[];
  total: number;
  /** Strike with the largest call GEX. */
  callWall?: number;
  /** Strike with the largest |put GEX|. */
  putWall?: number;
  /** Underlying price where total GEX crosses zero (nearest crossing to spot), if one exists on the grid. */
  gammaFlip?: number;
}

export interface GexOptions {
  /** Valuation time, ms. Default Date.now(). */
  now?: number;
  /** Only these expiries (ms). Default all. */
  expiries?: number[];
  /** Flip search range as fractions of spot. Default ±30%. */
  flipRange?: [number, number];
  /** Grid points for the flip search. Default 121. */
  flipSteps?: number;
}

/**
 * Naive GEX for one quote, USD per 1% move: OI × Γ × S² × 0.01 × multiplier, signed +1 for calls and −1 for puts.
 * "Naive GEX" (as Chris Creamer describes it): assume dealers are long the calls (customers overwrite / sell calls)
 * and short the puts (customers buy protection), so call gamma stabilises (+) and put gamma destabilises (−).
 * Real dealer positioning is unknown; this is a convention, not observed data. Every expiry's forward is moved
 * proportionally with the hypothetical index price S (F′ = F × S / spot).
 */
export function quoteGex(o: OptionQuote, S: number, spot: number, now: number): number {
  const F = spot > 0 ? (o.underlying * S) / spot : S;
  const g = blackScholes({ type: o.type, S: F, K: o.strike, T: yearsTo(o.expiry, now), sigma: o.iv }).gamma;
  return (o.type === 'call' ? 1 : -1) * o.oi * g * F * F * 0.01 * o.multiplier;
}

/** Total naive GEX of all quotes at a hypothetical index price S. */
export function totalGexAt(options: OptionQuote[], S: number, spot: number, now: number): number {
  let sum = 0;
  for (const o of options) if (o.oi > 0) sum += quoteGex(o, S, spot, now);
  return sum;
}

/**
 * Per-strike naive GEX, totals, call wall (max call GEX), put wall (max |put GEX|) and the gamma flip:
 * total GEX re-evaluated over a price grid, flip = linear-interpolated zero crossing nearest to spot.
 */
export function computeGex(options: OptionQuote[], spot: number, o: GexOptions = {}): GexResult {
  const now = o.now ?? Date.now();
  const sel = o.expiries ? options.filter((q) => o.expiries!.includes(q.expiry)) : options;
  const map = new Map<number, GexStrike>();
  for (const q of sel) {
    if (!(q.oi > 0)) continue;
    let row = map.get(q.strike);
    if (!row) map.set(q.strike, (row = { strike: q.strike, callGex: 0, putGex: 0, net: 0 }));
    const g = quoteGex(q, spot, spot, now);
    if (q.type === 'call') row.callGex += g;
    else row.putGex += g;
    row.net += g;
  }
  const byStrike = [...map.values()].sort((a, b) => a.strike - b.strike);
  const total = byStrike.reduce((s, r) => s + r.net, 0);
  let callWall: GexStrike | undefined;
  let putWall: GexStrike | undefined;
  for (const r of byStrike) {
    if (r.callGex > 0 && (!callWall || r.callGex > callWall.callGex)) callWall = r;
    if (r.putGex < 0 && (!putWall || r.putGex < putWall.putGex)) putWall = r;
  }
  const [lo, hi] = o.flipRange ?? [0.7, 1.3];
  const curve = gexCurve(sel, spot, spot * lo, spot * hi, o.flipSteps ?? 121, now);
  return { spot, byStrike, total, callWall: callWall?.strike, putWall: putWall?.strike, gammaFlip: findFlip(curve, spot) };
}

/** Total naive GEX sampled at `steps` evenly spaced index prices in [lo, hi]: [price, gex][]. */
export function gexCurve(options: OptionQuote[], spot: number, lo: number, hi: number, steps: number, now = Date.now()): Array<[number, number]> {
  const n = Math.max(2, steps);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const S = lo + ((hi - lo) * i) / (n - 1);
    out.push([S, totalGexAt(options, S, spot, now)]);
  }
  return out;
}

/** Zero crossing of a sampled curve nearest to `ref`, by linear interpolation between the bracketing samples. */
export function findFlip(curve: Array<[number, number]>, ref: number): number | undefined {
  let best: number | undefined;
  for (let i = 1; i < curve.length; i++) {
    const [x0, y0] = curve[i - 1];
    const [x1, y1] = curve[i];
    if (y0 === 0) {
      if (best === undefined || Math.abs(x0 - ref) < Math.abs(best - ref)) best = x0;
      continue;
    }
    if (Math.sign(y0) === Math.sign(y1) || y1 === 0) continue;
    const x = x0 + ((x1 - x0) * y0) / (y0 - y1);
    if (best === undefined || Math.abs(x - ref) < Math.abs(best - ref)) best = x;
  }
  return best;
}

// ── OI statistics ────────────────────────────────────────────────────────────

/**
 * Max pain for one expiry: the strike K* minimising total holder payout at settlement,
 * Σ_calls OI × max(0, K* − K) + Σ_puts OI × max(0, K − K*), with candidates = listed strikes.
 */
export function maxPain(options: OptionQuote[], expiry: number): { strike: number; payout: number } | undefined {
  const sel = options.filter((o) => o.expiry === expiry);
  const strikes = [...new Set(sel.map((o) => o.strike))].sort((a, b) => a - b);
  let best: { strike: number; payout: number } | undefined;
  for (const k of strikes) {
    let pay = 0;
    for (const o of sel) pay += o.oi * o.multiplier * Math.max(0, o.type === 'call' ? k - o.strike : o.strike - k);
    if (!best || pay < best.payout) best = { strike: k, payout: pay };
  }
  return best;
}

/** Put/call open-interest ratio Σ put OI ÷ Σ call OI (optionally for one expiry). Undefined when there is no call OI. */
export function putCallOiRatio(options: OptionQuote[], expiry?: number): number | undefined {
  let p = 0;
  let c = 0;
  for (const o of options) {
    if (expiry !== undefined && o.expiry !== expiry) continue;
    if (o.type === 'put') p += o.oi;
    else c += o.oi;
  }
  return c > 0 ? p / c : undefined;
}

// ── Payoff ───────────────────────────────────────────────────────────────────

export interface Leg {
  kind: OptionType | 'underlying';
  /** Signed size: + long, − short (coins/contracts). */
  qty: number;
  /** Strike (options only). */
  strike?: number;
  /** Entry price per unit, USD (option premium or underlying entry). */
  entry: number;
  /** Option expiry, ms. */
  expiry?: number;
  /** Vol for T+n valuation, fraction. */
  iv?: number;
}

export interface PayoffPoint {
  price: number;
  /** P&L at the earliest option expiry (later legs valued with BS at their remaining time). */
  atExpiry: number;
  /** P&L at `now + days` using BS (constant IV, r = 0). */
  tPlusN: number;
}

/**
 * Multi-leg P&L over a price grid, USD: Σ qty × (value(S) − entry).
 * value = intrinsic at the leg's own expiry, otherwise BS(S, K, T_remaining, iv); underlying legs are linear.
 * Curve 1 is at the earliest option expiry, curve 2 at now + `days`.
 */
export function payoff(legs: Leg[], priceGrid: number[], opts: { now?: number; days?: number } = {}): PayoffPoint[] {
  const now = opts.now ?? Date.now();
  const expiries = legs.filter((l) => l.kind !== 'underlying' && l.expiry !== undefined).map((l) => l.expiry!);
  const firstExp = expiries.length ? Math.min(...expiries) : now;
  const tN = now + (opts.days ?? 0) * 86_400_000;
  const legValue = (l: Leg, S: number, at: number) => {
    if (l.kind === 'underlying') return S;
    const T = ((l.expiry ?? at) - at) / YEAR_MS;
    return blackScholes({ type: l.kind, S, K: l.strike ?? S, T: T > 0 ? T : 0, sigma: l.iv ?? 0 }).price;
  };
  return priceGrid.map((S) => {
    let a = 0;
    let b = 0;
    for (const l of legs) {
      a += l.qty * (legValue(l, S, firstExp) - l.entry);
      b += l.qty * (legValue(l, S, Math.min(tN, l.expiry ?? tN)) - l.entry);
    }
    return { price: S, atExpiry: a, tPlusN: b };
  });
}

/** Builds a payoff leg from a chain quote at its mark (USD premium = mark BTC × underlying). */
export function legFromQuote(o: OptionQuote, qty: number): Leg {
  return { kind: o.type, qty, strike: o.strike, entry: o.markUsd, expiry: o.expiry, iv: o.iv };
}

/** Evenly spaced price grid of `n` points over [lo, hi]. */
export function priceGrid(lo: number, hi: number, n = 101): number[] {
  return Array.from({ length: Math.max(2, n) }, (_, i) => lo + ((hi - lo) * i) / (Math.max(2, n) - 1));
}
