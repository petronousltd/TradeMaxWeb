import { ccxtSymbols, ccxtVenue, isCcxtKind } from './ccxtFeed';
import { DERIV_PUBLIC_WS } from './deriv';
import { publicFetch } from './publicRest';
import { IS_WEB } from '../web/flags';
import { APEX_PRODUCTS } from './ninjaBridge';
import { isVendorKind, vendorPickerSymbols } from './vendors';
import { TRADINGVIEW_POPULAR } from './tradingview';
import { mt5Symbols } from './mt5Data';
import { assetName, genericName, nameFromLogo, withNames } from './assetNames';
import { parseVestExchangeInfo, parseVestTickers, VEST_REST, vestGroup } from './vest';
import { BREAKOUT_MARKETS } from './breakout';
import { dexPoolPickerSymbols } from './dexPool';
import { cachedWeltradeSpecs, loadWeltradeSpecs, parseWeltradeSymbols, weltradeSpecsFresh, rememberWeltradeSpecs, WELTRADE_SYMBOLS_URL } from './weltrade';
import { feedKey } from './keyStore';

/**
 * Live instrument lists per venue for the symbol picker. Each venue's public REST "tickers" endpoint gives
 * both the tradable symbols and 24h volume, so the list can be sorted by liquidity. Every parser is pure
 * (tested on recorded shapes); `fetchSymbols` falls back to a static popular list when a venue is unreachable
 * (blocked region, DNS filter, offline).
 */

export interface SymbolInfo {
  /** Exact symbol the venue's feed expects (BTCUSDT, BTC-USDT-SWAP, PF_XBTUSD, BTC-PERPETUAL, BTC…). */
  symbol: string;
  base: string;
  quote: string;
  last?: number;
  /** 24h volume in quote currency (USD-ish), for sorting. */
  quoteVolume?: number;
  /** Non-monetary activity measure used for sorting when there is no quote volume (e.g. Deriv trade_count). */
  activity?: number;
  /** Human-readable instrument name (Deriv: "Volatility 100 (1s) Index"). */
  name?: string;
  /** Price increment / pip (Deriv active_symbols pip_size), used for the auto row size. */
  pip?: number;
  /** Venue category (Deriv market: forex, indices, synthetic_index, commodities, cryptocurrency; stocks...). */
  market?: string;
  /** The venue's maximum leverage for this market and its maintenance margin (% of the order value), when it says. */
  maxLeverage?: number;
  mmPct?: number;
  /** DEX pool coins (src/coin/universe.ts): 24 h change %, pool liquidity USD, chain id, token address, pair creation (ms), sources that listed it. */
  chg24?: number;
  liq?: number;
  chain?: string;
  token?: string;
  createdAt?: number;
  sources?: string[];
}

export interface SymbolList {
  venue: string;
  symbols: SymbolInfo[];
  /** True when the live list could not be fetched and the static fallback is shown. */
  fallback: boolean;
  error?: string;
  at: number;
}

type Json = Record<string, unknown>;
const n = (x: unknown) => (x === undefined || x === null || x === '' ? undefined : Number(x));
const byVolume = (a: SymbolInfo, b: SymbolInfo) =>
  (b.quoteVolume ?? -1) - (a.quoteVolume ?? -1) || (b.activity ?? -1) - (a.activity ?? -1) || a.symbol.localeCompare(b.symbol);

/** Binance USDⓈ-M /fapi/v1/ticker/24hr — only USDT/USDC perps (dated futures contain "_"). */
export function parseBinance(rows: Json[]): SymbolInfo[] {
  return rows
    .filter((r) => !String(r.symbol).includes('_') && /(USDT|USDC)$/.test(String(r.symbol)))
    .map((r) => {
      const s = String(r.symbol);
      return { symbol: s, base: s.replace(/(USDT|USDC)$/, ''), quote: s.endsWith('USDC') ? 'USDC' : 'USDT', last: n(r.lastPrice), quoteVolume: n(r.quoteVolume) };
    });
}

/** Bybit /v5/market/tickers?category=linear → result.list (turnover24h = quote volume). Dated futures contain "-". */
export function parseBybit(body: Json): SymbolInfo[] {
  const list = ((body.result as Json | undefined)?.list as Json[] | undefined) ?? [];
  return list
    .filter((r) => !String(r.symbol).includes('-'))
    .map((r) => {
      const s = String(r.symbol);
      return { symbol: s, base: s.replace(/(USDT|USDC|PERP)$/, ''), quote: s.endsWith('USDC') ? 'USDC' : 'USDT', last: n(r.lastPrice), quoteVolume: n(r.turnover24h) };
    });
}

/** OKX /api/v5/market/tickers?instType=SWAP → data (volCcy24h is in base coin → × last). */
export function parseOkx(body: Json): SymbolInfo[] {
  // Coin-margined swaps (BTC-USD-SWAP) count in $ contracts, not coins: their sizes would be wrong everywhere.
  return ((body.data as Json[] | undefined) ?? []).filter((r) => !String(r.instId).endsWith('-USD-SWAP')).map((r) => {
    const s = String(r.instId);
    const [base, quote] = s.split('-');
    const last = n(r.last);
    const baseVol = n(r.volCcy24h);
    return { symbol: s, base, quote, last, quoteVolume: last !== undefined && baseVol !== undefined ? last * baseVol : undefined };
  });
}

/** Bitget /api/v2/mix/market/tickers?productType=USDT-FUTURES → data. */
export function parseBitget(body: Json): SymbolInfo[] {
  return ((body.data as Json[] | undefined) ?? []).map((r) => {
    const s = String(r.symbol);
    return { symbol: s, base: s.replace(/USDT$/, ''), quote: 'USDT', last: n(r.lastPr), quoteVolume: n(r.quoteVolume ?? r.usdtVolume) };
  });
}

/** Coinbase Exchange /products (+ optional /products/stats for 24h volume & last). */
export function parseCoinbase(products: Json[], stats: Record<string, Json> = {}): SymbolInfo[] {
  return products
    .filter((p) => p.status === 'online' && !p.trading_disabled)
    .map((p) => {
      const s = String(p.id);
      const st = stats[s]?.stats_24hour as Json | undefined;
      const last = n(st?.last);
      const vol = n(st?.volume);
      return { symbol: s, base: String(p.base_currency), quote: String(p.quote_currency), last, quoteVolume: last !== undefined && vol !== undefined ? last * vol : undefined };
    });
}

/** Kraken Futures /derivatives/api/v3/tickers → tickers (perpetuals only: PF_ prefix). */
export function parseKraken(body: Json): SymbolInfo[] {
  return ((body.tickers as Json[] | undefined) ?? [])
    .filter((t) => /^PF_/.test(String(t.symbol)) && !t.suspended)
    .map((t) => {
      const s = String(t.symbol);
      const base = s.replace(/^PF_/, '').replace(/USD$/, '');
      return { symbol: s, base: base === 'XBT' ? 'BTC' : base, quote: 'USD', last: n(t.last), quoteVolume: n(t.volumeQuote) };
    });
}

/** Deribit public/get_book_summary_by_currency?kind=future (per currency) → perpetuals only. */
export function parseDeribit(rows: Json[]): SymbolInfo[] {
  return rows
    .filter((r) => String(r.instrument_name).endsWith('PERPETUAL'))
    .map((r) => {
      const s = String(r.instrument_name);
      return { symbol: s, base: s.split(/[-_]/)[0], quote: s.includes('_USDC') ? 'USDC' : 'USD', last: n(r.last), quoteVolume: n(r.volume_usd) };
    });
}

/** Hyperliquid info {type:'metaAndAssetCtxs'} → [meta.universe, assetCtxs] aligned by index. */
export function parseHyperliquid(body: unknown): SymbolInfo[] {
  const [meta, ctxs] = body as [{ universe: Array<{ name: string; isDelisted?: boolean; maxLeverage?: number }> }, Json[]];
  return meta.universe
    .map((u, i) => ({ u, c: ctxs[i] ?? {} }))
    .filter(({ u }) => !u.isDelisted)
    .map(({ u, c }) => ({
      symbol: u.name,
      base: u.name,
      quote: 'USD',
      last: n(c.markPx),
      quoteVolume: n(c.dayNtlVlm),
      // Hyperliquid: maintenance margin = half the initial margin at the maximum leverage.
      ...(typeof u.maxLeverage === 'number' && u.maxLeverage > 0 ? { maxLeverage: u.maxLeverage, mmPct: 50 / u.maxLeverage } : {}),
    }));
}

/**
 * Deriv `active_symbols` ("brief") response -> symbols. Field names differ by gateway: the public gateway
 * returns `underlying_symbol` / `underlying_symbol_name`, the legacy v3 API `symbol` / `display_name`.
 * Suspended instruments are dropped; closed markets (forex at weekends) are kept. `pip_size` here is the
 * price increment (0.00001), unlike the tick stream's `pip_size` which is a decimal count.
 */
export function parseDerivActiveSymbols(body: Json): SymbolInfo[] {
  const rows = (body.active_symbols as Json[] | undefined) ?? [];
  return rows
    .filter((r) => !r.is_trading_suspended)
    .map((r) => {
      const s = String(r.underlying_symbol ?? r.symbol);
      const fx = /^(frx|cry)([A-Z]{3,4})([A-Z]{3})$/.exec(s);
      return {
        symbol: s,
        base: fx ? fx[2] + fx[3] : s,
        quote: fx ? fx[3] : '',
        name: String(r.underlying_symbol_name ?? r.display_name ?? s),
        market: String(r.market ?? ''),
        pip: n(r.pip_size),
        activity: n(r.trade_count),
      };
    });
}

/**
 * Bitstamp GET /api/v2/trading-pairs-info/ (+ optional GET /api/v2/ticker/ for last & 24h volume).
 * Only pairs with trading "Enabled". Ticker rows are matched by `pair` ("BTC/USD") = pairs-info `name`.
 */
export function parseBitstamp(pairs: Json[], tickers: Json[] = []): SymbolInfo[] {
  const byPair = new Map(tickers.map((t) => [String(t.pair), t]));
  return pairs
    .filter((p) => p.trading === 'Enabled')
    .map((p) => {
      const name = String(p.name);
      const [base, quote] = name.split('/');
      const t = byPair.get(name);
      const last = n(t?.last);
      const vol = n(t?.volume);
      return { symbol: String(p.url_symbol), base, quote, last, quoteVolume: last !== undefined && vol !== undefined ? last * vol : undefined };
    });
}

const USDISH = /^(USD|USDT|UST|USDC|PERP)$/;

/** Bitfinex asset codes → common tickers (UST = Tether; perp legs end in F0). */
function bitfinexAsset(code: string): string {
  const c = code.replace(/F0$/, '');
  return c === 'UST' ? 'USDT' : c === 'UDC' ? 'USDC' : c;
}

/**
 * Bitfinex GET /v2/tickers?symbols=ALL → trading pairs ('t…'; funding 'f…' rows are skipped).
 * Row: [SYMBOL, BID, BID_SIZE, ASK, ASK_SIZE, DAILY_CHANGE, DAILY_CHANGE_REL, LAST_PRICE, VOLUME (base), HIGH, LOW].
 * Pairs with 4+ letter assets use a colon (tDOGE:USD, perps tBTCF0:USTF0). Test pairs are dropped.
 */
export function parseBitfinexTickers(rows: unknown[][]): SymbolInfo[] {
  return rows
    .filter((r) => typeof r[0] === 'string' && /^t/.test(r[0]) && !/TEST/.test(r[0]))
    .map((r) => {
      const s = String(r[0]);
      const pair = s.slice(1);
      const [b, q] = pair.includes(':') ? pair.split(':') : [pair.slice(0, 3), pair.slice(3)];
      const base = bitfinexAsset(b);
      const quote = bitfinexAsset(q);
      const last = n(r[7]);
      const vol = n(r[8]);
      return { symbol: s, base, quote, last, quoteVolume: USDISH.test(quote) && last !== undefined && vol !== undefined ? last * vol : undefined, market: /F0$/.test(q) ? 'perp' : 'spot' };
    });
}

/** BitMEX GET /api/v1/instrument/active → open perpetuals (FFWCSX) and dated futures (FFCCSX). XBT shown as BTC. */
export function parseBitmexInstruments(rows: Json[]): SymbolInfo[] {
  return rows
    .filter((r) => r.state === 'Open' && (r.typ === 'FFWCSX' || r.typ === 'FFCCSX'))
    .map((r) => {
      const root = String(r.rootSymbol ?? r.underlying ?? '');
      return {
        symbol: String(r.symbol),
        base: root === 'XBT' ? 'BTC' : root,
        quote: String(r.quoteCurrency ?? ''),
        last: n(r.lastPrice),
        // foreignNotional24h is in the quote currency (USD for XBTUSD, USDT for XBTUSDT).
        quoteVolume: n(r.foreignNotional24h),
        market: r.typ === 'FFWCSX' ? 'perp' : 'futures',
      };
    });
}

/** Phemex GET /md/v3/ticker/24hr/all → USDⓈ-M perpetuals (unscaled "Rp"/"Rv" fields; turnoverRv = quote volume). */
export function parsePhemexTickers(body: Json): SymbolInfo[] {
  return ((body.result as Json[] | undefined) ?? [])
    .filter((r) => /^[A-Z0-9]+(USDT|USDC)$/.test(String(r.symbol)))
    .map((r) => {
      const s = String(r.symbol);
      return { symbol: s, base: s.replace(/(USDT|USDC)$/, ''), quote: s.endsWith('USDC') ? 'USDC' : 'USDT', last: n(r.lastRp), quoteVolume: n(r.turnoverRv) };
    });
}

/** WhiteBIT GET /api/v4/public/ticker → {MARKET: {last_price, quote_volume, base_volume, isFrozen}}; BASE_PERP = USDT perps. */
export function parseWhitebitTickers(body: Record<string, Json>): SymbolInfo[] {
  return Object.entries(body)
    .filter(([s, r]) => s.includes('_') && !r.isFrozen)
    .map(([s, r]) => {
      const [base, q] = s.split('_');
      const quote = q === 'PERP' ? 'USDT' : q;
      return { symbol: s, base, quote, last: n(r.last_price), quoteVolume: USDISH.test(q) ? n(r.quote_volume) : undefined, market: q === 'PERP' ? 'perp' : 'spot' };
    });
}

/** Finnhub free-tier websocket symbols (US stocks; OANDA forex; crypto - may be geo-blocked upstream). */
/** Energy markets on Hyperliquid's HIP-3 "xyz" dex (symbol prefix is case-sensitive). */
export const ENERGY_MARKETS: SymbolInfo[] = [
  { symbol: 'xyz:CL', base: 'WTI', quote: 'USD', name: 'WTI crude oil' },
  { symbol: 'xyz:BRENTOIL', base: 'BRENT', quote: 'USD', name: 'Brent crude oil' },
  { symbol: 'xyz:NATGAS', base: 'NATGAS', quote: 'USD', name: 'Natural gas (Henry Hub)' },
  { symbol: 'xyz:TTF', base: 'TTF', quote: 'EUR', name: 'Dutch TTF natural gas' },
  { symbol: 'xyz:HO', base: 'HO', quote: 'USD', name: 'Heating oil / diesel' },
  { symbol: 'xyz:XLE', base: 'XLE', quote: 'USD', name: 'Energy sector ETF (XLE)' },
  { symbol: 'xyz:CVX', base: 'CVX', quote: 'USD', name: 'Chevron' },
];

export const FINNHUB_POPULAR: SymbolInfo[] = [
  ...['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA', 'AMD', 'NFLX', 'SPY', 'QQQ', 'IWM'].map((s) => ({ symbol: s, base: s, quote: 'USD', market: 'stocks' })),
  ...['EUR_USD', 'GBP_USD', 'USD_JPY', 'AUD_USD', 'USD_CAD', 'XAU_USD'].map((p) => ({ symbol: `OANDA:${p}`, base: p.replace('_', ''), quote: p.split('_')[1], market: 'forex' })),
  ...['BTCUSDT', 'ETHUSDT'].map((p) => ({ symbol: `BINANCE:${p}`, base: p, quote: 'USDT', market: 'crypto' })),
];

/** Alpaca: US stocks and ETFs (IEX) — the most traded first; with your keys the picker loads every active asset. */
const ALPACA_STOCKS = [
  'SPY', 'QQQ', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA', 'AMD', 'NFLX', 'IWM', 'DIA', 'GLD', 'TLT',
  'SLV', 'USO', 'UNG', 'GDX', 'XLE', 'XLF', 'XLK', 'XLV', 'XLI', 'XLY', 'XLP', 'XLU', 'SMH', 'SOXX', 'ARKK', 'TQQQ', 'SQQQ', 'SOXL', 'SOXS', 'UVXY', 'VXX', 'HYG', 'LQD', 'IEF', 'SHY', 'EEM', 'EFA', 'FXI', 'EWZ', 'IBIT', 'ETHA',
  'AVGO', 'TSM', 'ORCL', 'CRM', 'ADBE', 'INTC', 'QCOM', 'MU', 'ARM', 'PLTR', 'SNOW', 'SHOP', 'UBER', 'ABNB', 'COIN', 'MSTR', 'HOOD', 'SOFI', 'PYPL', 'SQ', 'RBLX', 'NIO', 'BABA', 'PDD', 'JD',
  'JPM', 'BAC', 'GS', 'MS', 'WFC', 'C', 'V', 'MA', 'BRK.B', 'XOM', 'CVX', 'OXY', 'BA', 'CAT', 'DE', 'GE', 'LMT', 'WMT', 'COST', 'TGT', 'HD', 'NKE', 'MCD', 'SBUX', 'KO', 'PEP', 'DIS', 'JNJ', 'PFE', 'MRK', 'LLY', 'NVO', 'UNH', 'ABBV',
];
/** Alpaca's crypto exchange (24/7; history and REST quotes need no key). */
const ALPACA_CRYPTO = ['BTC/USD', 'ETH/USD', 'SOL/USD', 'DOGE/USD', 'XRP/USD', 'LTC/USD', 'LINK/USD', 'AVAX/USD', 'BCH/USD', 'UNI/USD', 'AAVE/USD', 'DOT/USD', 'SHIB/USD', 'PEPE/USD', 'TRUMP/USD', 'BTC/USDT', 'ETH/USDT', 'BTC/USDC', 'ETH/USDC', 'ETH/BTC'];
export const ALPACA_POPULAR: SymbolInfo[] = [
  ...ALPACA_STOCKS.map((s) => ({ symbol: s, base: s, quote: 'USD', market: 'stocks' })),
  ...ALPACA_CRYPTO.map((s) => ({ symbol: s, base: s.split('/')[0], quote: s.split('/')[1], market: 'crypto', name: `${s.split('/')[0]} · Alpaca crypto (24/7)` })),
];

/**
 * Every active, tradable Alpaca asset (/v2/assets, us_equity + crypto) with the user's keys — paper keys on
 * paper-api, live keys on api.alpaca.markets (the API sends CORS headers). OTC names are left out (no IEX data).
 * The curated list comes first so the picker opens on the familiar names. Option contracts are typed (OCC symbol)
 * or opened from the Option tab.
 */
export async function alpacaAssets(fetchFn: FetchLike, key = feedKey('alpacaKey'), secret = feedKey('alpacaSecret')): Promise<SymbolInfo[]> {
  if (!key || !secret) return ALPACA_POPULAR.slice();
  const H = { headers: { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret } };
  const get = async (host: string, cls: string) => {
    const r = await fetchFn(`https://${host}/v2/assets?status=active&asset_class=${cls}`, H);
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
    return (await r.json()) as Json[];
  };
  let host = 'paper-api.alpaca.markets';
  let eq: Json[];
  try {
    eq = await get(host, 'us_equity');
  } catch (e) {
    if ((e as { status?: number }).status !== 401 && (e as { status?: number }).status !== 403) throw e;
    host = 'api.alpaca.markets'; // live-account keys
    eq = await get(host, 'us_equity');
  }
  const cr = await get(host, 'crypto').catch(() => [] as Json[]);
  const seen = new Set<string>();
  const out: SymbolInfo[] = [];
  const add = (x: SymbolInfo) => {
    if (seen.has(x.symbol)) return;
    seen.add(x.symbol);
    out.push(x);
  };
  const names = new Map<string, string>();
  for (const a of eq) if (typeof a.symbol === 'string' && typeof a.name === 'string') names.set(a.symbol, a.name);
  for (const p of ALPACA_POPULAR) add(p.market === 'stocks' && names.has(p.symbol) ? { ...p, name: names.get(p.symbol) } : p);
  for (const a of cr) if (a.tradable !== false && typeof a.symbol === 'string' && a.symbol.includes('/')) add({ symbol: a.symbol, base: a.symbol.split('/')[0], quote: a.symbol.split('/')[1], name: typeof a.name === 'string' ? a.name : undefined, market: 'crypto' });
  const rest = eq.filter((a) => a.tradable !== false && typeof a.symbol === 'string' && a.exchange !== 'OTC').sort((a, b) => String(a.symbol).localeCompare(String(b.symbol)));
  for (const a of rest) add({ symbol: String(a.symbol), base: String(a.symbol), quote: 'USD', name: typeof a.name === 'string' ? a.name : undefined, market: 'stocks' });
  return out;
}

const DERIV_POPULAR = ['R_100', 'R_75', 'R_50', 'R_25', 'R_10', '1HZ100V', '1HZ75V', '1HZ50V', 'BOOM1000', 'CRASH1000', 'BOOM500', 'CRASH500', 'JD10', 'stpRNG', 'frxEURUSD', 'frxGBPUSD', 'frxUSDJPY', 'frxAUDUSD', 'frxXAUUSD', 'OTC_NDX', 'OTC_SPC', 'OTC_DJI', 'OTC_GDAXI', 'cryBTCUSD', 'cryETHUSD'];

const POPULAR = ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'SUI', 'TON', 'DOT', 'ARB', 'OP', 'PEPE'];

/** Static fallback in each venue's symbol format. */
export function fallbackSymbols(kind: string): SymbolInfo[] {
  const cx = ccxtVenue(kind);
  if (cx) return [{ symbol: cx.symbol, base: cx.symbol.split('/')[0], quote: cx.symbol.split('/')[1].split(':')[0] }];
  const fmt: Record<string, (b: string) => SymbolInfo> = {
    binance: (b) => ({ symbol: `${b}USDT`, base: b, quote: 'USDT' }),
    bybit: (b) => ({ symbol: `${b}USDT`, base: b, quote: 'USDT' }),
    bitget: (b) => ({ symbol: `${b}USDT`, base: b, quote: 'USDT' }),
    okx: (b) => ({ symbol: `${b}-USDT-SWAP`, base: b, quote: 'USDT' }),
    coinbase: (b) => ({ symbol: `${b}-USD`, base: b, quote: 'USD' }),
    kraken: (b) => ({ symbol: `PF_${b === 'BTC' ? 'XBT' : b}USD`, base: b, quote: 'USD' }),
    deribit: (b) => ({ symbol: `${b}-PERPETUAL`, base: b, quote: 'USD' }),
    hyperliquid: (b) => ({ symbol: b, base: b, quote: 'USD' }),
    phemex: (b) => ({ symbol: `${b}USDT`, base: b, quote: 'USDT' }),
  };
  if (kind === 'bitfinex')
    return [
      ...['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'DOT'].map((b) => ({ symbol: b.length === 3 ? `t${b}USD` : `t${b}:USD`, base: b, quote: 'USD', market: 'spot' })),
      ...['BTC', 'ETH', 'SOL', 'XRP'].map((b) => ({ symbol: `t${b}F0:USTF0`, base: b, quote: 'USDT', market: 'perp' })),
    ];
  if (kind === 'bitmex')
    return ['XBTUSD', 'ETHUSD', 'XBTUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'LINKUSDT', 'LTCUSDT', 'ADAUSDT'].map((s) => ({
      symbol: s,
      base: s.startsWith('XBT') ? 'BTC' : s.replace(/USDT?$/, ''),
      quote: s.endsWith('USDT') ? 'USDT' : 'USD',
      market: 'perp',
    }));
  if (kind === 'whitebit')
    return [
      ...['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'].map((b) => ({ symbol: `${b}_PERP`, base: b, quote: 'USDT', market: 'perp' })),
      ...POPULAR.slice(0, 12).map((b) => ({ symbol: `${b}_USDT`, base: b, quote: 'USDT', market: 'spot' })),
    ];
  if (kind === 'deriv') return DERIV_POPULAR.map((s) => ({ symbol: s, base: s.replace(/^(frx|cry)/, ''), quote: '' }));
  if (kind === 'weltrade') return ['EURUSD', 'GBPUSD', 'USDJPY', 'XAUUSD', 'BTCUSD', 'US30', 'NAS100', 'SP500'].map((b) => ({ symbol: `${b}_r`, base: b, quote: '' }));
  if (kind === 'bitstamp')
    // Bitstamp REST sends no CORS headers, so in a browser renderer the live list fails and this list is used.
    return ['btcusd', 'ethusd', 'xrpusd', 'solusd', 'dogeusd', 'adausd', 'linkusd', 'ltcusd', 'avaxusd', 'usdcusd', 'btceur', 'etheur', 'btcgbp', 'eurusd', 'gbpusd'].map((s) => ({ symbol: s, base: s.slice(0, -3).toUpperCase(), quote: s.slice(-3).toUpperCase() }));
  if (kind === 'finnhub') return FINNHUB_POPULAR.slice();
  if (kind === 'energy') return ENERGY_MARKETS.map((m) => ({ ...m }));
  if (kind === 'breakout') return breakoutList();
  if (kind === 'vest') return VEST_POPULAR.map(([symbol, base, name, market]) => ({ symbol, base, quote: 'USD', name: `${base} · ${name}`, market }));
  if (kind === 'alpaca') return ALPACA_POPULAR.slice();
  if (kind === 'tradingview') return TRADINGVIEW_POPULAR.map((x) => ({ ...x }));
  if (kind === 'apex') return APEX_PRODUCTS.map(([s, name, market]) => ({ symbol: s, base: s, quote: 'USD', name: `${s} · ${name}`, market }));
  // Brokers & data vendors: CME roots (front month resolved at connect) + vendor-format examples; any symbol can be typed.
  if (isVendorKind(kind))
    return vendorPickerSymbols(kind).map((x) => ({ symbol: x.symbol, base: x.symbol, quote: 'USD', name: x.name, market: kind === 'lse' ? (/forex|Gold|Silver/.test(x.name) ? 'forex' : /crypto/.test(x.name) ? 'crypto' : /futures/.test(x.name) ? 'futures' : 'stocks') : 'futures' }));
  const f = fmt[kind];
  if (!f) return [];
  return (kind === 'deribit' ? ['BTC', 'ETH'] : POPULAR).map(f);
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

async function getJson(fetchFn: FetchLike, url: string, init?: RequestInit): Promise<unknown> {
  const r = await fetchFn(url, init);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** Vest Markets static fallback (the live list has every market: ~50 stocks, gold / oil, 7 FX pairs, 5 coins). */
const VEST_POPULAR: Array<[string, string, string, string]> = [
  ['NDX-USD-PERP', 'NQ', 'NASDAQ 100 E-mini', 'indices'],
  ['SPX-USD-PERP', 'ES', 'S&P 500 E-mini', 'indices'],
  ['YM-USD-PERP', 'YM', 'E-mini Dow', 'indices'],
  ['RTY-USD-PERP', 'RTY', 'E-mini Russell 2000', 'indices'],
  ['GC-PERP', 'GC', 'Gold Futures', 'commodities'],
  ['CL-PERP', 'CL', 'WTI Crude Oil', 'commodities'],
  ['SI-PERP', 'SI', 'Silver', 'commodities'],
  ['NG-PERP', 'NG', 'Natural Gas', 'commodities'],
  ['PL-PERP', 'PL', 'Platinum', 'commodities'],
  ['HG-PERP', 'HG', 'Copper', 'commodities'],
  ['BZ-PERP', 'BZ', 'Brent Crude Oil', 'commodities'],
  ['QQQ-USD-PERP', 'QQQ', 'Invesco QQQ', 'etfs'],
  ['SPY-USD-PERP', 'SPY', 'SPDR S&P 500 ETF', 'etfs'],
  ['IWM-USD-PERP', 'IWM', 'iShares Russell 2000 ETF', 'etfs'],
  ['SMH-USD-PERP', 'SMH', 'VanEck Semiconductor ETF', 'etfs'],
  ['GLD-USD-PERP', 'GLD', 'SPDR Gold Shares', 'etfs'],
  ['SLV-USD-PERP', 'SLV', 'iShares Silver Trust', 'etfs'],
  ['GDX-USD-PERP', 'GDX', 'VanEck Gold Miners ETF', 'etfs'],
  ['EWY-USD-PERP', 'EWY', 'iShares MSCI South Korea ETF', 'etfs'],
  ['EUR-USD-PERP', 'EUR', 'EUR / USD', 'forex'],
  ['GBP-USD-PERP', 'GBP', 'GBP / USD', 'forex'],
  ['JPY-USD-PERP', 'JPY', 'JPY / USD', 'forex'],
  ['BTC-PERP', 'BTC', 'Bitcoin', 'crypto'],
  ['ETH-PERP', 'ETH', 'Ethereum', 'crypto'],
  ['SOL-PERP', 'SOL', 'Solana', 'crypto'],
  ['NVDA-USD-PERP', 'NVDA', 'NVIDIA', 'stocks'],
  ['TSLA-USD-PERP', 'TSLA', 'Tesla', 'stocks'],
  ['AAPL-USD-PERP', 'AAPL', 'Apple Inc', 'stocks'],
];

/** Breakout Prop's markets with its limits in the name (price / volume filled from the Hyperliquid twin). */
function breakoutList(): SymbolInfo[] {
  return BREAKOUT_MARKETS.map(([symbol, coin, market, max, lev, fee]) => ({
    symbol,
    base: coin.replace(/^xyz:/, '').replace(/^k(?=[A-Z])/, ''),
    quote: 'USD',
    market,
    name: `${lev}× · max $${max.toLocaleString('en-US')} · fee ${fee}% · priced from Hyperliquid ${coin}`,
  }));
}

/** Breakout markets with live price and 24h volume from Hyperliquid (main perp dex + the xyz RWA dex). */
async function fetchBreakoutSymbols(fetchFn: FetchLike): Promise<SymbolInfo[]> {
  const info = (dex?: string) =>
    getJson(fetchFn, 'https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dex ? { type: 'metaAndAssetCtxs', dex } : { type: 'metaAndAssetCtxs' }),
    }).then(parseHyperliquid);
  const [main, xyz] = await Promise.all([info(), info('xyz').catch(() => [] as SymbolInfo[])]);
  const live = new Map([...main, ...xyz].map((s) => [s.symbol, s]));
  const coinOf = new Map(BREAKOUT_MARKETS.map((m) => [m[0], m[1]]));
  return breakoutList()
    .map((s) => ({ ...s, ...pick(live.get(coinOf.get(s.symbol) ?? '')) }))
    .sort((a, b) => (b.quoteVolume ?? 0) - (a.quoteVolume ?? 0));
}

/** Every Vest market: exchangeInfo (names, ticks, class) + 24h volume + mark price. */
async function fetchVestSymbols(fetchFn: FetchLike): Promise<SymbolInfo[]> {
  const info = parseVestExchangeInfo(await getJson(fetchFn, `${VEST_REST}/v3/exchangeInfo`));
  const [vol, latest] = await Promise.all([
    getJson(fetchFn, `${VEST_REST}/v3/ticker/24hr`).then(parseVestTickers).catch(() => new Map<string, { quoteVolume?: number }>()),
    getJson(fetchFn, `${VEST_REST}/v3/ticker/latest`).then(parseVestTickers).catch(() => new Map<string, { mark?: number }>()),
  ]);
  return info
    .filter((m) => m.trading)
    .map((m) => ({
      symbol: m.symbol,
      base: m.display,
      quote: 'USD',
      // Vest's own names are "PLTR Perpetual Future": the asset's name from the shared map, else the company in the logo.
      name: `${m.display} · ${assetName(m.display, 'USD', vestGroup(m), 'vest') ?? (genericName(m.name, { symbol: m.symbol, base: m.display }) ? (nameFromLogo(m.logo) ?? m.name) : m.name)}`,
      market: vestGroup(m),
      pip: Number.isFinite(m.tick) && m.tick > 0 ? m.tick : undefined,
      ...(m.maxLev ? { maxLeverage: m.maxLev, mmPct: m.mmPct } : {}),
      last: (latest.get(m.symbol) as { mark?: number } | undefined)?.mark,
      quoteVolume: (vol.get(m.symbol) as { quoteVolume?: number } | undefined)?.quoteVolume,
    }))
    .sort((a, b) => (b.quoteVolume ?? 0) - (a.quoteVolume ?? 0));
}

const cache = new Map<string, SymbolList>();

/** Last price of a symbol from the most recent live list for that venue (for auto row size). */
export function cachedPrice(kind: string, symbol: string): number | undefined {
  const l = cache.get(kind);
  return l && !l.fallback ? l.symbols.find((s) => s.symbol === symbol)?.last : undefined;
}

/** The venue's leverage limit and maintenance margin for a symbol, from any loaded list (the active feed's first). */
export function symbolLimits(symbol: string, kind?: string): { maxLeverage?: number; mmPct?: number } {
  const want = symbol.trim().toUpperCase();
  if (!want) return {};
  const lists = [...(kind && cache.get(kind) ? [cache.get(kind)!] : []), ...cache.values()];
  for (const l of lists) {
    const hit = l.symbols.find((s) => s.symbol.toUpperCase() === want && s.maxLeverage);
    if (hit) return { maxLeverage: hit.maxLeverage, mmPct: hit.mmPct };
  }
  return {};
}

/** Full entry for a symbol from the most recent live list for that venue (pip size, name …). */
export function cachedSymbol(kind: string, symbol: string): SymbolInfo | undefined {
  const l = cache.get(kind);
  return l && !l.fallback ? l.symbols.find((s) => s.symbol === symbol) : undefined;
}

/**
 * Footprint row size from price: ~0.006% of price rounded to a 1/2/5 step
 * (BTC 81,000 → 5, ETH 3,000 → 0.2, SOL 180 → 0.01, DOGE 0.2 → 0.00001).
 */
export function rowSizeForPrice(price: number): number {
  const raw = price * 0.00006;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return Number(((m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p).toPrecision(6));
}

/** Live symbol list for a feed kind, sorted by 24h quote volume; cached for `maxAgeMs`. */
// ── Kept lists: the last good list of each market stays on the device, so the picker fills at once next time ──
const KEEP_KEY = 'trademax.symbols.v1.';
const KEEP_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const KEEP_MAX_CHARS = 1_500_000;
function readKept(kind: string): SymbolList | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    const v = JSON.parse(localStorage.getItem(KEEP_KEY + kind) ?? 'null') as SymbolList | null;
    if (!v?.at || !Array.isArray(v.symbols) || !v.symbols.length || Date.now() - v.at > KEEP_MAX_AGE_MS) return undefined;
    return { venue: kind, symbols: v.symbols, fallback: false, at: v.at };
  } catch {
    return undefined;
  }
}
function keep(list: SymbolList): void {
  try {
    if (typeof localStorage === 'undefined' || list.fallback || !list.symbols.length) return;
    const text = JSON.stringify({ at: list.at, symbols: list.symbols });
    if (text.length <= KEEP_MAX_CHARS) localStorage.setItem(KEEP_KEY + list.venue, text);
  } catch {
    /* storage full / unavailable */
  }
}
/**
 * The newest list of a market already at hand (this session's, else the one kept on the device, up to 7 days old),
 * without any network. The picker shows it at once while fetchSymbols refreshes it.
 */
export function peekSymbols(kind: string): SymbolList | undefined {
  const hit = cache.get(kind);
  if (hit && !hit.fallback) return hit;
  return readKept(kind) ?? hit;
}
const inflightLists = new Map<string, Promise<SymbolList>>();
/** Starts loading a market's list in the background (e.g. at start-up), so opening the picker is instant. */
export function prefetchSymbols(kind: string): void {
  if (kind) fetchSymbols(kind).catch(() => {});
}

export async function fetchSymbols(kind: string, opts: { fetch?: FetchLike; maxAgeMs?: number } = {}): Promise<SymbolList> {
  const { maxAgeMs = 5 * 60_000 } = opts;
  // Tests pass their own fetch: no sharing, no device storage.
  if (opts.fetch) return fetchSymbolsNow(kind, opts);
  const hit = cache.get(kind);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit;
  const kept = readKept(kind);
  if (kept && Date.now() - kept.at < maxAgeMs) {
    cache.set(kind, kept);
    return kept;
  }
  let p = inflightLists.get(kind);
  if (!p) {
    p = fetchSymbolsNow(kind, opts)
      .then((list) => {
        keep(list);
        // A blocked venue: the last good list beats the short static fallback.
        if (list.fallback && kept) {
          const old = { ...kept, error: list.error };
          cache.set(kind, old);
          return old;
        }
        return list;
      })
      .finally(() => inflightLists.delete(kind));
    inflightLists.set(kind, p);
  }
  return p;
}

async function fetchSymbolsNow(kind: string, opts: { fetch?: FetchLike; maxAgeMs?: number } = {}): Promise<SymbolList> {
  const { maxAgeMs = 5 * 60_000 } = opts;
  const fetchFn: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i));
  const pub: FetchLike = opts.fetch ?? publicFetch;
  const hit = cache.get(kind);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit;

  let symbols: SymbolInfo[];
  try {
    switch (kind) {
      case 'binance':
        symbols = parseBinance((await getJson(fetchFn, 'https://fapi.binance.com/fapi/v1/ticker/24hr')) as Json[]);
        break;
      case 'bybit':
        symbols = parseBybit((await getJson(fetchFn, 'https://api.bybit.com/v5/market/tickers?category=linear')) as Json);
        break;
      case 'okx':
        symbols = parseOkx((await getJson(fetchFn, 'https://www.okx.com/api/v5/market/tickers?instType=SWAP')) as Json);
        break;
      case 'bitget':
        symbols = parseBitget((await getJson(fetchFn, 'https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES')) as Json);
        break;
      case 'coinbase': {
        const products = (await getJson(fetchFn, 'https://api.exchange.coinbase.com/products')) as Json[];
        const stats = (await getJson(fetchFn, 'https://api.exchange.coinbase.com/products/stats').catch(() => ({}))) as Record<string, Json>;
        symbols = parseCoinbase(products, stats);
        break;
      }
      case 'kraken':
        // No CORS header on this host: the web build goes through its server.
        symbols = parseKraken((await getJson(IS_WEB ? pub : fetchFn, 'https://futures.kraken.com/derivatives/api/v3/tickers')) as Json);
        break;
      case 'deribit': {
        const parts = await Promise.all(
          ['BTC', 'ETH', 'USDC'].map((c) =>
            getJson(fetchFn, `https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${c}&kind=future`).then(
              (j) => ((j as Json).result as Json[]) ?? [],
            ),
          ),
        );
        symbols = parseDeribit(parts.flat());
        break;
      }
      case 'hyperliquid':
        symbols = parseHyperliquid(
          await getJson(fetchFn, 'https://api.hyperliquid.xyz/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
          }),
        );
        break;
      case 'energy': {
        const live = parseHyperliquid(
          await getJson(fetchFn, 'https://api.hyperliquid.xyz/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'metaAndAssetCtxs', dex: 'xyz' }),
          }),
        );
        symbols = ENERGY_MARKETS.map((m) => ({ ...m, ...pick(live.find((l) => l.symbol === m.symbol)) }));
        break;
      }
      // No CORS on these four: publicFetch goes through the desktop main process / dev proxy.
      case 'bitfinex':
        symbols = parseBitfinexTickers((await getJson(pub, 'https://api-pub.bitfinex.com/v2/tickers?symbols=ALL')) as unknown[][]);
        break;
      case 'bitmex':
        symbols = parseBitmexInstruments((await getJson(pub, 'https://www.bitmex.com/api/v1/instrument/active')) as Json[]);
        break;
      case 'phemex':
        symbols = parsePhemexTickers((await getJson(pub, 'https://api.phemex.com/md/v3/ticker/24hr/all')) as Json);
        break;
      case 'dexpool':
        // GeckoTerminal trending pools on every network (any other pool: type network:poolAddress).
        symbols = await dexPoolPickerSymbols();
        break;
      case 'whitebit':
        symbols = parseWhitebitTickers((await getJson(pub, 'https://whitebit.com/api/v4/public/ticker')) as Record<string, Json>);
        break;
      case 'deriv':
        symbols = parseDerivActiveSymbols(await fetchDerivActiveSymbols());
        break;
      case 'vest':
        symbols = await fetchVestSymbols(IS_WEB ? pub : fetchFn); // no CORS on Vest REST (web: via its server)
        break;
      case 'weltrade': {
        // CORS-open list; RAW_SPREAD (…_r) + SyntX with their groups (src/feeds/weltrade.ts).
        // The app's own fetch shares one download with the connect check (and keeps it on the device).
        const specs = opts.fetch ? parseWeltradeSymbols(await getJson(fetchFn, WELTRADE_SYMBOLS_URL)) : weltradeSpecsFresh() ? cachedWeltradeSpecs() : await loadWeltradeSpecs();
        if (opts.fetch) rememberWeltradeSpecs(specs);
        symbols = specs.map((s) => ({ symbol: s.code, base: s.base, quote: s.quote, name: s.name, pip: s.pip, market: s.group, last: s.last }));
        break;
      }
      case 'breakout':
        symbols = await fetchBreakoutSymbols(fetchFn);
        break;
      case 'bitstamp': {
        const pairs = (await getJson(fetchFn, 'https://www.bitstamp.net/api/v2/trading-pairs-info/')) as Json[];
        const tickers = (await getJson(fetchFn, 'https://www.bitstamp.net/api/v2/ticker/').catch(() => [])) as Json[];
        symbols = parseBitstamp(pairs, Array.isArray(tickers) ? tickers : []);
        break;
      }
      case 'alpaca':
        symbols = await alpacaAssets(fetchFn).catch(() => fallbackSymbols(kind));
        break;
      case 'finnhub':
      case 'tradingview':
      case 'apex':
        // No free symbol-search endpoint (or keyed): curated static list; any ticker can be typed.
        symbols = fallbackSymbols(kind);
        break;
      default:
        if (isVendorKind(kind)) {
          symbols = fallbackSymbols(kind);
          break;
        }
        if (isCcxtKind(kind)) {
          symbols = await ccxtSymbols(kind);
          break;
        }
        if (kind === 'mt5') {
          // Your MT5 terminal's Market Watch, through the bridge EA's data API (v3).
          symbols = (await mt5Symbols()).map((s) => ({
            symbol: s.symbol,
            base: s.base || s.symbol,
            quote: s.profit,
            last: s.bid,
            name: s.description || undefined,
            pip: s.tickSize || undefined,
            market: s.path.split('\\')[0] || undefined,
          }));
          break;
        }
        return { venue: kind, symbols: [], fallback: false, at: Date.now() };
    }
    if (!symbols.length) throw new Error('empty list');
  } catch (e) {
    // Fallbacks are cached briefly so a blocked venue isn't hammered on every keystroke.
    const fb: SymbolList = { venue: kind, symbols: withNames(fallbackSymbols(kind), kind), fallback: true, error: String(e), at: Date.now() - maxAgeMs + 30_000 };
    cache.set(kind, fb);
    return fb;
  }
  const list: SymbolList = { venue: kind, symbols: withNames(symbols, kind).sort(byVolume), fallback: false, at: Date.now() };
  cache.set(kind, list);
  return list;
}

/**
 * Deriv instrument list over the public WebSocket gateway (Deriv has no public REST for this).
 * Resolves with the raw `active_symbols` response; rejects on error/timeout.
 */
export function fetchDerivActiveSymbols(url = DERIV_PUBLIC_WS, timeoutMs = 8000): Promise<Json> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      return reject(e);
    }
    const done = (fn: () => void) => {
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      fn();
    };
    const timer = setTimeout(() => done(() => reject(new Error('timeout'))), timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ active_symbols: 'brief' }));
    ws.onerror = () => done(() => reject(new Error('websocket error (blocked or offline?)')));
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(String(ev.data)) as Json;
        if (m.error) done(() => reject(new Error(String((m.error as Json).message))));
        else if (m.msg_type === 'active_symbols') done(() => resolve(m));
      } catch (e) {
        done(() => reject(e));
      }
    };
  });
}

/** Clears the cache for one venue (or all) — the picker's refresh button. */
export function clearSymbolCache(kind?: string): void {
  if (kind) cache.delete(kind);
  else cache.clear();
}

/**
 * Search ranking: exact symbol > exact base asset > prefix of symbol/base > substring; ties keep volume order.
 * Matching ignores case and separators, so "btc usdt", "btc-usdt" and "BTCUSDT" all find BTCUSDT.
 */
export function searchSymbols(list: SymbolInfo[], query: string, limit = 80): SymbolInfo[] {
  const q = query.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!q) return list.slice(0, limit);
  const scored: Array<[number, number, SymbolInfo]> = [];
  list.forEach((s, i) => {
    const sym = s.symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const base = s.base.toUpperCase();
    // The asset's name matches too ("palantir", "gold", "euro") — after every ticker match.
    const nm = s.name ? s.name.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
    const score = sym === q ? 0 : base === q ? 1 : sym.startsWith(q) || base.startsWith(q) ? 2 : sym.includes(q) ? 3 : q.length >= 3 && nm.includes(q) ? 4 : -1;
    if (score >= 0) scored.push([score, i, s]);
  });
  return scored
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .slice(0, limit)
    .map((x) => x[2]);
}

/** Live price/volume fields of a listing row (keeps the curated name and base). */
function pick(x: SymbolInfo | undefined): Partial<SymbolInfo> {
  return x ? { last: x.last, quoteVolume: x.quoteVolume } : {};
}
