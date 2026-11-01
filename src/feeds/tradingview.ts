import { FeedBase, MarketFeed } from './feed';
import type { SymbolInfo } from './symbols';

/**
 * TradingView integrations that use only legitimate, documented paths. TradingView has no public market-data
 * API and its chart socket is off-limits, so the app never connects to TradingView for data:
 *  - feed kind 'tradingview': a TradingView-style symbol ("NYMEX:CL1!") resolved to a FREE Hyperliquid market
 *    (crypto perps, or the HIP-3 "xyz" dex for commodities, indices, FX and US stocks);
 *  - alert webhooks: TradingView POSTs alerts to a URL you expose (tunnel) → electron/tvWebhook.cjs;
 *  - "Open in TradingView": opens tradingview.com/chart/?symbol=… in the user's browser;
 *  - Pine Script export of the app's current levels.
 */

export interface TvResolution {
  /** 'energy' = Hyperliquid xyz dex (EnergyFeed accepts any xyz:<ASSET>); 'none' = no free source. */
  kind: 'hyperliquid' | 'okx' | 'energy' | 'none';
  symbol: string;
  /** Short status note: "TradingView NYMEX:CL1! → Hyperliquid xyz:CL". */
  note: string;
  /** Footprint row for xyz markets (instrument tick or a sensible step). */
  row?: number;
}

const CRYPTO_EXCHANGES = new Set(['BINANCE', 'BYBIT', 'OKX', 'COINBASE', 'KRAKEN', 'BITSTAMP', 'BITGET', 'BITFINEX', 'CRYPTO', 'CRYPTOCAP', 'DERIBIT', 'HYPERLIQUID', 'MEXC', 'KUCOIN', 'GEMINI', 'PHEMEX', 'BINANCEUS']);
const CURRENCIES = new Set(['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'NZD', 'CAD', 'CHF', 'CNH', 'SEK', 'NOK', 'MXN', 'ZAR', 'TRY', 'SGD', 'HKD', 'PLN', 'DKK', 'HUF', 'CZK']);
/** US stock venues: their tickers map to xyz:<TICKER>. */
const US_STOCK_EXCHANGES = new Set(['NASDAQ', 'NYSE', 'AMEX', 'NYSEARCA', 'ARCA', 'BATS', 'CBOE_BZX']);

/** Hyperliquid xyz assets with their footprint row. */
const XYZ_ROW: Record<string, number> = {
  CL: 0.01, BRENTOIL: 0.01, NATGAS: 0.001, HO: 0.0001, GOLD: 0.1, SILVER: 0.005, COPPER: 0.0005, PLATINUM: 0.1, PALLADIUM: 0.5,
  SP500: 0.25, XYZ100: 0.25, JP225: 5, NIFTY: 1, EUR: 0.00005, GBP: 0.00005, JPY: 0.005,
};

/** Futures roots (continuous "1!" or dated) → xyz asset. */
const FUT_TO_XYZ: Record<string, string> = {
  CL: 'CL', MCL: 'CL', QM: 'CL', BRN: 'BRENTOIL', BZ: 'BRENTOIL', NG: 'NATGAS', QG: 'NATGAS', HO: 'HO',
  GC: 'GOLD', MGC: 'GOLD', SI: 'SILVER', SIL: 'SILVER', HG: 'COPPER', PL: 'PLATINUM', PA: 'PALLADIUM',
  ES: 'SP500', MES: 'SP500', NQ: 'XYZ100', MNQ: 'XYZ100', NKD: 'JP225', NIY: 'JP225', '6E': 'EUR', M6E: 'EUR', '6B': 'GBP',
};

/** Index / CFD / spot names → xyz asset. */
const NAME_TO_XYZ: Record<string, string> = {
  GOLD: 'GOLD', XAUUSD: 'GOLD', SILVER: 'SILVER', XAGUSD: 'SILVER', COPPER: 'COPPER', XCUUSD: 'COPPER', PLATINUM: 'PLATINUM', XPTUSD: 'PLATINUM', XPDUSD: 'PALLADIUM',
  USOIL: 'CL', WTI: 'CL', UKOIL: 'BRENTOIL', BRENT: 'BRENTOIL', NATURALGAS: 'NATGAS', NGAS: 'NATGAS',
  SPX: 'SP500', SPX500: 'SP500', US500: 'SP500', SP500: 'SP500', NDX: 'XYZ100', NAS100: 'XYZ100', US100: 'XYZ100',
  NI225: 'JP225', JP225: 'JP225', NIFTY: 'NIFTY', NIFTY50: 'NIFTY',
  EURUSD: 'EUR', GBPUSD: 'GBP', USDJPY: 'JPY',
};

/** Listed on xyz once but delisted now: report "no free source" instead of an empty chart. */
const DELISTED: Record<string, string> = { VIX: 'xyz:VIX', DXY: 'xyz:DXY', TTF: 'xyz:TTF' };

const STOCK_ROW = 0.01;

/** Splits "EXCHANGE:SYMBOL" (exchange optional). */
export function splitTvSymbol(raw: string): { exchange: string; symbol: string } {
  const s = raw.trim().toUpperCase();
  const m = /^([A-Z0-9_]+):(.+)$/.exec(s);
  return m ? { exchange: m[1], symbol: m[2] } : { exchange: '', symbol: s };
}

/**
 * TradingView symbol → free Hyperliquid source. NYMEX:CL1!→xyz:CL, TVC:GOLD→xyz:GOLD, SP:SPX→xyz:SP500,
 * OANDA:EURUSD→xyz:EUR, NASDAQ:AAPL→xyz:AAPL, BINANCE:BTCUSDT→Hyperliquid BTC, OKX:ETHUSDT.P→OKX ETH-USDT-SWAP.
 * Anything without a free equivalent resolves to kind 'none'.
 */
export function resolveTradingViewSymbol(raw: string): TvResolution {
  const tv = raw.trim().toUpperCase();
  const { exchange, symbol } = splitTvSymbol(tv);
  const xyz = (asset: string, row = XYZ_ROW[asset] ?? STOCK_ROW): TvResolution => ({ kind: 'energy', symbol: `xyz:${asset}`, note: `TradingView ${tv} → Hyperliquid xyz:${asset}`, row });
  const none = (why = ''): TvResolution => ({ kind: 'none', symbol: tv, note: `no free source for ${tv}${why}` });

  // Crypto
  const cryptoLike = /^[A-Z0-9]{2,12}(USDT|USDC|PERP)(\.P)?$|^[A-Z0-9]{2,12}USD\.P$/.test(symbol);
  if (CRYPTO_EXCHANGES.has(exchange) || (!exchange && cryptoLike)) {
    const base = symbol.replace(/\.P$/, '').replace(/(USDT|USDC|BUSD|USD|PERP)$/, '').replace(/^XBT$/, 'BTC') || 'BTC';
    if (exchange === 'OKX') return { kind: 'okx', symbol: `${base}-USDT-SWAP`, note: `TradingView ${tv} → OKX ${base}-USDT-SWAP` };
    return { kind: 'hyperliquid', symbol: base, note: `TradingView ${tv} → Hyperliquid ${base}` };
  }
  // Delisted xyz markets
  if (DELISTED[symbol] && !US_STOCK_EXCHANGES.has(exchange)) return none(` (${DELISTED[symbol]} is delisted)`);
  // Futures: ES1!, CL2! (front-month proxy), ESZ2026
  const cont = /^([A-Z0-9]+?)(\d{1,2})!$/.exec(symbol);
  const dated = /^([A-Z0-9]{1,4}?)[FGHJKMNQUVXZ](\d{4}|\d{2})$/.exec(symbol);
  const root = cont?.[1] ?? (dated && /^(CME|CME_MINI|CBOT|CBOT_MINI|NYMEX|COMEX|ICEUS|ICEEUR|OSE)$/.test(exchange) ? dated[1] : undefined);
  if (root !== undefined) return FUT_TO_XYZ[root] ? xyz(FUT_TO_XYZ[root]) : none();
  // Index / CFD / FX names (not on stock exchanges: NYSE:GOLD is Barrick Gold)
  if (NAME_TO_XYZ[symbol] && !US_STOCK_EXCHANGES.has(exchange)) return xyz(NAME_TO_XYZ[symbol]);
  // Other FX pairs: no free source
  if (/^[A-Z]{6}$/.test(symbol) && CURRENCIES.has(symbol.slice(0, 3)) && CURRENCIES.has(symbol.slice(3))) return none();
  // US stocks / ETFs → xyz:<TICKER> (bare tickers are assumed US)
  // (a ticker equal to an xyz commodity/index/FX name, e.g. NYSE:GOLD = Barrick, has no free source)
  if ((US_STOCK_EXCHANGES.has(exchange) || !exchange) && /^[A-Z]{1,6}$/.test(symbol)) return XYZ_ROW[symbol] !== undefined ? none() : xyz(symbol, STOCK_ROW);
  return none();
}

// ── Reverse mapping for "Open in TradingView" ───────────────────────────────

const TV_FUT_EXCHANGE: Record<string, string> = {
  ES: 'CME_MINI', MES: 'CME_MINI', NQ: 'CME_MINI', MNQ: 'CME_MINI', RTY: 'CME_MINI', M2K: 'CME_MINI',
  YM: 'CBOT_MINI', MYM: 'CBOT_MINI',
  CL: 'NYMEX', MCL: 'NYMEX', QM: 'NYMEX', NG: 'NYMEX', HO: 'NYMEX', RB: 'NYMEX', BZ: 'NYMEX', PL: 'NYMEX', PA: 'NYMEX',
  GC: 'COMEX', MGC: 'COMEX', SI: 'COMEX', HG: 'COMEX',
  ZN: 'CBOT', ZB: 'CBOT', ZF: 'CBOT', ZT: 'CBOT', UB: 'CBOT', ZC: 'CBOT', ZS: 'CBOT', ZW: 'CBOT', ZL: 'CBOT', ZM: 'CBOT',
  '6E': 'CME', '6B': 'CME', '6J': 'CME', '6A': 'CME', '6C': 'CME', '6S': 'CME', BTC: 'CME', MBT: 'CME', ETH: 'CME',
};

/** xyz asset → TradingView symbol. */
const XYZ_TO_TV: Record<string, string> = {
  CL: 'NYMEX:CL1!', BRENTOIL: 'ICEEUR:BRN1!', NATGAS: 'NYMEX:NG1!', HO: 'NYMEX:HO1!', GOLD: 'COMEX:GC1!', SILVER: 'COMEX:SI1!', COPPER: 'COMEX:HG1!',
  PLATINUM: 'NYMEX:PL1!', PALLADIUM: 'NYMEX:PA1!', SP500: 'CME_MINI:ES1!', XYZ100: 'CME_MINI:NQ1!', JP225: 'TVC:NI225', NIFTY: 'NSE:NIFTY',
  EUR: 'FX:EURUSD', GBP: 'FX:GBPUSD', JPY: 'FX:USDJPY', TTF: 'ICEEUR:TFM1!', XLE: 'AMEX:XLE', CVX: 'NYSE:CVX',
};

const futTv = (root: string) => `${TV_FUT_EXCHANGE[root] ? TV_FUT_EXCHANGE[root] + ':' : ''}${root}1!`;

/** Best TradingView symbol for the app's current feed kind + symbol (undefined = no sensible equivalent). */
export function toTradingViewSymbol(kind: string, symbol: string): string | undefined {
  const s = symbol.trim();
  if (!s) return undefined;
  const u = s.toUpperCase();
  const xyz = /^XYZ:(.+)$/.exec(u);
  if (xyz && (kind === 'energy' || kind === 'hyperliquid')) return XYZ_TO_TV[xyz[1]] ?? xyz[1];
  switch (kind) {
    case 'tradingview':
      return u;
    case 'apex':
    case 'ninja': {
      const root = /^([A-Z0-9]{1,4}?)(?:[FGHJKMNQUVXZ]\d{1,4}|\s+\d{2}-\d{2})?$/.exec(u)?.[1] ?? u;
      return futTv(root);
    }
    case 'binance':
      return `BINANCE:${u}.P`;
    case 'bybit':
      return `BYBIT:${u}.P`;
    case 'bitget':
      return `BITGET:${u}.P`;
    case 'okx':
      return `OKX:${u.replace(/-SWAP$/, '').replace(/-/g, '')}${u.endsWith('-SWAP') ? '.P' : ''}`;
    case 'coinbase':
      return `COINBASE:${u.replace(/-/g, '')}`;
    case 'kraken':
      return `KRAKEN:${u.replace(/^PF_/, '').replace(/^XBT/, 'BTC')}`;
    case 'deribit':
      return `DERIBIT:${u.split('-')[0]}USD.P`;
    case 'hyperliquid':
      return `BINANCE:${u}USDT.P`;
    case 'bitstamp':
      return `BITSTAMP:${u}`;
    case 'deriv': {
      const fx = /^FRX([A-Z]{6})$/.exec(u);
      return fx ? `FX:${fx[1]}` : undefined;
    }
    case 'finnhub':
      return u.startsWith('OANDA:') ? u.replace('_', '') : u;
    case 'alpaca':
      return u;
    default:
      return undefined;
  }
}

export const tradingViewChartUrl = (tvSymbol: string) => `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tvSymbol)}`;

// ── Feed preset ─────────────────────────────────────────────────────────────

/** Popular TradingView symbols for the picker (all resolve to a free Hyperliquid/OKX market). */
export const TRADINGVIEW_POPULAR: SymbolInfo[] = [
  ['NYMEX:CL1!', 'WTI crude (→ xyz:CL)'],
  ['ICEEUR:BRN1!', 'Brent crude (→ xyz:BRENTOIL)'],
  ['NYMEX:NG1!', 'Natural gas (→ xyz:NATGAS)'],
  ['COMEX:GC1!', 'Gold (→ xyz:GOLD)'],
  ['TVC:GOLD', 'Gold CFD (→ xyz:GOLD)'],
  ['COMEX:SI1!', 'Silver (→ xyz:SILVER)'],
  ['COMEX:HG1!', 'Copper (→ xyz:COPPER)'],
  ['CME_MINI:ES1!', 'E-mini S&P 500 (→ xyz:SP500)'],
  ['SP:SPX', 'S&P 500 index (→ xyz:SP500)'],
  ['CME_MINI:NQ1!', 'E-mini Nasdaq-100 (→ xyz:XYZ100)'],
  ['TVC:NI225', 'Nikkei 225 (→ xyz:JP225)'],
  ['OANDA:EURUSD', 'EUR/USD (→ xyz:EUR)'],
  ['OANDA:GBPUSD', 'GBP/USD (→ xyz:GBP)'],
  ['OANDA:USDJPY', 'USD/JPY (→ xyz:JPY)'],
  ['NASDAQ:AAPL', 'Apple (→ xyz:AAPL)'],
  ['NASDAQ:NVDA', 'NVIDIA (→ xyz:NVDA)'],
  ['NASDAQ:TSLA', 'Tesla (→ xyz:TSLA)'],
  ['NASDAQ:MSFT', 'Microsoft (→ xyz:MSFT)'],
  ['BINANCE:BTCUSDT', 'Bitcoin (→ Hyperliquid BTC)'],
  ['BINANCE:ETHUSDT', 'Ether (→ Hyperliquid ETH)'],
  ['OKX:SOLUSDT.P', 'Solana perp (→ OKX)'],
].map(([symbol, name]) => ({ symbol, base: splitTvSymbol(symbol).symbol, quote: '', name, market: 'tradingview' }));

/**
 * Wraps the resolved free feed: same trades/books; the status line names the source actually used
 * (short: "TradingView NYMEX:CL1! → Hyperliquid xyz:CL"). `inner` is exposed for history backfill.
 */
export class TradingViewPresetFeed extends FeedBase {
  readonly name = 'TradingView';
  readonly rowSizeHint: number;
  readonly hasDepth: boolean;

  constructor(
    readonly symbol: string,
    readonly inner: MarketFeed,
    readonly resolution: TvResolution,
  ) {
    super();
    this.rowSizeHint = inner.rowSizeHint;
    this.hasDepth = inner.hasDepth;
    inner.onTrade((t) => this.emitTrade(t));
    inner.onBook((b) => this.emitBook(b));
    // Live: just the mapping. Problems: mapping + the source's own reason.
    inner.onStatus((s, d) => this.emitStatus(s, s === 'live' || !d ? resolution.note : `${resolution.note}: ${d}`));
  }

  start(): void {
    this.inner.start();
  }

  stop(): void {
    this.inner.stop();
  }
}

/** A TradingView symbol with no free equivalent: reports that once, delivers nothing. */
export class TradingViewNoSourceFeed extends FeedBase {
  readonly name = 'TradingView';
  readonly rowSizeHint = 0.01;
  readonly hasDepth = false;

  constructor(
    readonly symbol: string,
    readonly resolution: TvResolution,
  ) {
    super();
  }

  start(): void {
    this.emitStatus('error', this.resolution.note);
  }

  stop(): void {
    this.emitStatus('stopped');
  }
}

// ── Webhook alerts (shape produced by electron/tvWebhook.cjs) ───────────────

export interface TvAlert {
  id: number;
  receivedAt: number;
  format: 'json' | 'text';
  ticker?: string;
  exchange?: string;
  price?: number;
  side?: 'buy' | 'sell' | 'flat';
  qty?: number;
  stop?: number;
  target?: number;
  interval?: string;
  message?: string;
  strategy?: { action?: string; contracts?: number; position?: string };
}

export type PaperDecision =
  | { action: 'enter'; side: 'long' | 'short'; qty: number; stop: number; target?: number }
  | { action: 'reverse'; side: 'long' | 'short'; qty: number; stop: number; target?: number }
  | { action: 'flatten' }
  | { action: 'skip'; reason: string };

/**
 * What a TradingView alert means for the PAPER broker. Stop defaults to `stopRows` rows from the reference
 * price (alert price, else last trade) when the alert carries none.
 */
export function alertToPaperOrder(
  a: TvAlert,
  ctx: { lastPrice?: number; rowSize: number; position?: 'long' | 'short'; defaultQty?: number; stopRows?: number },
): PaperDecision {
  if (!a.side) return { action: 'skip', reason: 'alert has no side/action' };
  if (a.side === 'flat') return ctx.position ? { action: 'flatten' } : { action: 'skip', reason: 'already flat' };
  const side = a.side === 'buy' ? 'long' : 'short';
  if (ctx.position === side) return { action: 'skip', reason: `already ${side}` };
  const ref = a.price ?? ctx.lastPrice;
  if (ref === undefined || !(ref > 0)) return { action: 'skip', reason: 'no price yet (start a feed)' };
  const qty = a.qty && a.qty > 0 ? a.qty : ctx.defaultQty ?? 1;
  const dist = Math.max(ctx.rowSize, ctx.rowSize * (ctx.stopRows ?? 20));
  const stop = a.stop !== undefined && (side === 'long' ? a.stop < ref : a.stop > ref) ? a.stop : side === 'long' ? ref - dist : ref + dist;
  const target = a.target !== undefined && (side === 'long' ? a.target > ref : a.target < ref) ? a.target : undefined;
  return { action: ctx.position ? 'reverse' : 'enter', side, qty, stop, target };
}

/** Message body to paste into a TradingView alert (strategy placeholders). */
export function pineAlertJsonTemplate(secret = 'YOUR_SECRET'): string {
  return [
    '{',
    `  "passphrase": "${secret.replace(/["\\]/g, '')}",`,
    '  "ticker": "{{ticker}}",',
    '  "exchange": "{{exchange}}",',
    '  "price": {{close}},',
    '  "side": "{{strategy.order.action}}",',
    '  "qty": {{strategy.order.contracts}},',
    '  "position": "{{strategy.market_position}}",',
    '  "interval": "{{interval}}",',
    '  "time": "{{timenow}}",',
    '  "message": "{{strategy.order.comment}}"',
    '}',
  ].join('\n');
}

/** Pine v5 snippet that fires a webhook-ready alert() from an indicator condition. */
export function pineAlertSnippet(secret = 'YOUR_SECRET'): string {
  const s = secret.replace(/["'\\]/g, '');
  return [
    '//@version=5',
    'indicator("TradeMax webhook alert", overlay = true)',
    'longCond = ta.crossover(ta.ema(close, 9), ta.ema(close, 21))',
    'shortCond = ta.crossunder(ta.ema(close, 9), ta.ema(close, 21))',
    `msg(side) => '{"passphrase":"${s}","ticker":"' + syminfo.ticker + '","exchange":"' + syminfo.prefix + '","side":"' + side + '","price":' + str.tostring(close) + ',"interval":"' + timeframe.period + '"}'`,
    'if longCond',
    '    alert(msg("buy"), alert.freq_once_per_bar_close)',
    'if shortCond',
    '    alert(msg("sell"), alert.freq_once_per_bar_close)',
  ].join('\n');
}

export interface PineLevel {
  label: string;
  price: number;
  color?: string;
}

/** Pine v5 indicator drawing the given horizontal levels (e.g. prior value area, VWAP, setup levels). */
export function pineLevelsScript(title: string, symbol: string, levels: PineLevel[]): string {
  const clean = (x: string) => x.replace(/["\\\n\r]/g, ' ').slice(0, 60);
  const lines = levels
    .filter((l) => Number.isFinite(l.price))
    .map((l) => `hline(${Number(l.price.toPrecision(10))}, "${clean(l.label)}", color = ${/^#[0-9a-f]{6}$/i.test(l.color ?? '') ? `color.new(${l.color}, 0)` : 'color.orange'}, linestyle = hline.style_dashed)`);
  return [
    '//@version=5',
    `// Exported from TradeMax for ${clean(symbol)} at ${new Date().toISOString()}`,
    `indicator("${clean(title)}", overlay = true)`,
    ...(lines.length ? lines : ['// no levels available yet — start a feed and let a session complete']),
  ].join('\n');
}

/** Instrument key for loose comparisons: CME_MINI:ES1! / ES=F / ESZ2026 / ES → "ES"; OANDA:EURUSD / EURUSD=X → "EURUSD". */
export function instrumentKey(symbol: string): string {
  let s = splitTvSymbol(symbol).symbol;
  s = s.replace(/^XYZ:/, '').replace(/(=F|=X|\d{1,2}!|\.P|-SWAP|-PERPETUAL)$/, '');
  const dated = /^([A-Z0-9]{1,4}?)[FGHJKMNQUVXZ](\d{4}|\d{2})$/.exec(s);
  if (dated) s = dated[1];
  s = s.replace(/[-_/^ ]/g, '').replace(/(USDT|USDC|PERP)$/, '');
  return s.replace(/^PF/, '').replace(/^XBT/, 'BTC');
}

/** True when an alert's ticker plausibly refers to the chart's symbol (undefined ticker = matches). */
export function tickerMatches(alertTicker: string | undefined, chartSymbol: string): boolean {
  if (!alertTicker) return true;
  const a = instrumentKey(alertTicker);
  const b = instrumentKey(chartSymbol);
  if (!a || !b) return false;
  return a === b || (b.endsWith('USD') && a === b.slice(0, -3)) || (a.endsWith('USD') && b === a.slice(0, -3));
}
