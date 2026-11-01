/**
 * Aggregated open interest and funding across exchanges (Coinglass / Velo style), from FREE public REST
 * endpoints (no key, CORS-enabled). Response shapes verified live on 2026-10-29; fixtures in tests/fixtures/phase4.
 *
 *  Venue    Endpoint(s)                                                       OI unit in response        Funding interval
 *  Binance  /fapi/v1/openInterest, /fapi/v1/premiumIndex, /fapi/v1/fundingInfo  coins                      fundingInfo.fundingIntervalHours (absent ⇒ 8h)
 *  Bybit    /v5/market/tickers?category=linear                                coins (`openInterest`)      `fundingIntervalHour`
 *  OKX      /api/v5/public/open-interest, /api/v5/public/funding-rate          `oiCcy` coins, `oiUsd`      nextFundingTime − fundingTime
 *  Bitget   /api/v2/mix/market/ticker, /api/v2/mix/market/current-fund-rate    coins (`holdingAmount`)     `fundingRateInterval` (h)
 *  Deribit  /api/v2/public/get_book_summary_by_currency?kind=future           USD (inverse) ⇒ ÷ mark      continuous; `funding_8h` already per 8h
 *
 * Notes: Bybit also returns `singleOpenInterest` (= ½ `openInterest`); we use `openInterest`, the documented
 * field whose USD value matches third-party aggregators. Bitget's /open-interest returns the same number as
 * ticker `holdingAmount`, so one ticker call covers OI + mark + funding. Deribit row = the perpetual only
 * (like-for-like with the other perps); dated futures OI is reported separately in `deribitDatedOiUsd`.
 */

export type DerivVenue = 'Binance' | 'Bybit' | 'OKX' | 'Bitget' | 'Deribit';
export const DERIV_VENUES: DerivVenue[] = ['Binance', 'Bybit', 'OKX', 'Bitget', 'Deribit'];

export interface VenueDerivRow {
  venue: DerivVenue;
  symbol: string;
  markPrice: number;
  oiCoins: number;
  oiUsd: number;
  /** Rate as published, per funding interval (fraction, 0.0001 = 0.01%). */
  fundingRate: number;
  fundingIntervalHours: number;
  /** fundingRate × 8 / intervalHours. */
  funding8h: number;
  /** fundingRate × (24 / intervalHours) × 365 × 100. */
  fundingAnnualPct: number;
}

export interface AggregateDerivatives {
  baseCoin: string;
  at: number;
  rows: VenueDerivRow[];
  totalOiCoins: number;
  totalOiUsd: number;
  /** Σ funding8h × oiUsd / Σ oiUsd. */
  oiWeightedFunding8h: number;
  oiWeightedFundingAnnualPct: number;
  /** Deribit dated BTC/ETH futures OI (USD), not included in totals. */
  deribitDatedOiUsd?: number;
  errors: string[];
}

/** Normalises a per-interval funding rate: per8h = r·8/h, annual% = r·(24/h)·365·100. */
export function normaliseFunding(rate: number, intervalHours: number): { funding8h: number; fundingAnnualPct: number } {
  const h = intervalHours > 0 ? intervalHours : 8;
  return { funding8h: (rate * 8) / h, fundingAnnualPct: rate * (24 / h) * 365 * 100 };
}

function row(venue: DerivVenue, symbol: string, markPrice: number, oiCoins: number, fundingRate: number, h: number, oiUsd = oiCoins * markPrice): VenueDerivRow {
  if (![markPrice, oiCoins, fundingRate, oiUsd].every(Number.isFinite)) throw new Error(`${venue}: unexpected response shape`);
  return { venue, symbol, markPrice, oiCoins, oiUsd, fundingRate, fundingIntervalHours: h, ...normaliseFunding(fundingRate, h) };
}

// ── Pure parsers (one per venue; fed raw JSON) ────────────────────────────────

export function parseBinance(
  symbol: string,
  oi: { openInterest: string },
  prem: { markPrice: string; lastFundingRate: string },
  fundingInfo: Array<{ symbol: string; fundingIntervalHours: number }> | undefined,
): VenueDerivRow {
  const h = fundingInfo?.find((f) => f.symbol === symbol)?.fundingIntervalHours ?? 8;
  return row('Binance', symbol, Number(prem.markPrice), Number(oi.openInterest), Number(prem.lastFundingRate), h);
}

export function parseBybit(j: {
  result?: { list?: Array<{ symbol: string; markPrice: string; openInterest: string; openInterestValue: string; fundingRate: string; fundingIntervalHour?: string }> };
}): VenueDerivRow {
  const t = j.result?.list?.[0];
  if (!t) throw new Error('Bybit: empty ticker list');
  return row('Bybit', t.symbol, Number(t.markPrice), Number(t.openInterest), Number(t.fundingRate), Number(t.fundingIntervalHour) || 8, Number(t.openInterestValue));
}

export function parseOkx(
  oi: { data?: Array<{ instId: string; oiCcy: string; oiUsd: string }> },
  fr: { data?: Array<{ fundingRate: string; fundingTime: string; nextFundingTime: string }> },
): VenueDerivRow {
  const o = oi.data?.[0];
  const f = fr.data?.[0];
  if (!o || !f) throw new Error('OKX: empty data');
  const coins = Number(o.oiCcy);
  const usd = Number(o.oiUsd);
  const h = (Number(f.nextFundingTime) - Number(f.fundingTime)) / 3_600_000 || 8;
  return row('OKX', o.instId, usd / coins, coins, Number(f.fundingRate), h, usd);
}

export function parseBitget(
  tk: { data?: Array<{ symbol: string; markPrice: string; holdingAmount: string; fundingRate: string }> },
  fr: { data?: Array<{ fundingRateInterval: string }> },
): VenueDerivRow {
  const t = tk.data?.[0];
  if (!t) throw new Error('Bitget: empty ticker');
  return row('Bitget', t.symbol, Number(t.markPrice), Number(t.holdingAmount), Number(t.fundingRate), Number(fr.data?.[0]?.fundingRateInterval) || 8);
}

/** Deribit BTC/ETH futures are inverse: `open_interest` is USD, coins = USD / mark. */
export function parseDeribit(
  baseCoin: string,
  j: { result?: Array<{ instrument_name: string; open_interest: number; mark_price: number; funding_8h?: number }> },
): { row: VenueDerivRow; datedOiUsd: number } {
  const name = `${baseCoin.toUpperCase()}-PERPETUAL`;
  const list = j.result ?? [];
  const p = list.find((r) => r.instrument_name === name);
  if (!p) throw new Error(`Deribit: no ${name}`);
  const datedOiUsd = list.filter((r) => r !== p).reduce((s, r) => s + r.open_interest, 0);
  return { row: row('Deribit', name, p.mark_price, p.open_interest / p.mark_price, p.funding_8h ?? NaN, 8, p.open_interest), datedOiUsd };
}

/** Totals and OI-weighted funding over the rows that loaded. */
export function aggregateRows(baseCoin: string, rows: VenueDerivRow[], errors: string[] = [], at = Date.now()): AggregateDerivatives {
  const totalOiUsd = rows.reduce((s, r) => s + r.oiUsd, 0);
  const totalOiCoins = rows.reduce((s, r) => s + r.oiCoins, 0);
  const w8 = totalOiUsd > 0 ? rows.reduce((s, r) => s + r.funding8h * r.oiUsd, 0) / totalOiUsd : 0;
  return { baseCoin, at, rows, totalOiCoins, totalOiUsd, oiWeightedFunding8h: w8, oiWeightedFundingAnnualPct: w8 * 3 * 365 * 100, errors };
}

let binanceFundingInfo: Promise<Array<{ symbol: string; fundingIntervalHours: number }>> | undefined;

export interface FetchAggregateOptions {
  venues?: DerivVenue[];
  /** Injected for tests. */
  fetchFn?: typeof fetch;
}

/**
 * Fetches every venue in parallel for `baseCoin` (e.g. "BTC") vs USDT linear perps (Deribit: inverse
 * <COIN>-PERPETUAL, BTC/ETH only). A failing venue is skipped and reported in `errors`, never fatal.
 */
export async function fetchAggregateDerivatives(baseCoin: string, opts: FetchAggregateOptions = {}): Promise<AggregateDerivatives> {
  const f = opts.fetchFn ?? fetch;
  const base = baseCoin.toUpperCase().replace(/^XBT$/, 'BTC');
  const usdt = `${base}USDT`;
  const get = async <T>(url: string): Promise<T> => {
    const r = await f(url);
    if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`);
    return (await r.json()) as T;
  };
  const loaders: Record<DerivVenue, () => Promise<VenueDerivRow>> = {
    Binance: async () => {
      binanceFundingInfo ??= get<Array<{ symbol: string; fundingIntervalHours: number }>>('https://fapi.binance.com/fapi/v1/fundingInfo').catch(() => {
        binanceFundingInfo = undefined; // retry next time; 8h default meanwhile
        return [];
      });
      const [oi, prem, info] = await Promise.all([
        get<{ openInterest: string }>(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${usdt}`),
        get<{ markPrice: string; lastFundingRate: string }>(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${usdt}`),
        binanceFundingInfo,
      ]);
      return parseBinance(usdt, oi, prem, info);
    },
    Bybit: async () => parseBybit(await get(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${usdt}`)),
    OKX: async () => {
      const inst = `${base}-USDT-SWAP`;
      const [oi, fr] = await Promise.all([
        get<Parameters<typeof parseOkx>[0]>(`https://www.okx.com/api/v5/public/open-interest?instId=${inst}`),
        get<Parameters<typeof parseOkx>[1]>(`https://www.okx.com/api/v5/public/funding-rate?instId=${inst}`),
      ]);
      return parseOkx(oi, fr);
    },
    Bitget: async () => {
      const q = `symbol=${usdt}&productType=usdt-futures`;
      const [tk, fr] = await Promise.all([
        get<Parameters<typeof parseBitget>[0]>(`https://api.bitget.com/api/v2/mix/market/ticker?${q}`),
        get<Parameters<typeof parseBitget>[1]>(`https://api.bitget.com/api/v2/mix/market/current-fund-rate?${q}`),
      ]);
      return parseBitget(tk, fr);
    },
    Deribit: async () => {
      if (base !== 'BTC' && base !== 'ETH') throw new Error(`no inverse perpetual for ${base}`);
      const d = parseDeribit(base, await get(`https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${base}&kind=future`));
      datedOiUsd = d.datedOiUsd;
      return d.row;
    },
  };
  let datedOiUsd: number | undefined;
  const venues = opts.venues ?? DERIV_VENUES;
  const settled = await Promise.allSettled(venues.map((v) => loaders[v]()));
  const rows: VenueDerivRow[] = [];
  const errors: string[] = [];
  settled.forEach((s, i) => (s.status === 'fulfilled' ? rows.push(s.value) : errors.push(`${venues[i]}: ${String(s.reason?.message ?? s.reason)}`)));
  const out = aggregateRows(base, rows, errors);
  if (datedOiUsd !== undefined) out.deribitDatedOiUsd = datedOiUsd;
  return out;
}
