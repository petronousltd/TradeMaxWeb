import { AggregateFeed } from './aggregate';
import { AlpacaIexFeed, alpacaClass, alpacaSymbol } from './alpaca';
import { OANDA_DEFAULT_SYMBOL, OandaFeed, oandaInstrument, oandaRowSize } from './oanda';
import { desktopBrokerTransport } from '../exec/brokers/attach';
import { BinanceFuturesFeed } from './binance';
import { BitstampFeed, normalizeBitstampPair } from './bitstamp';
import { BybitLinearFeed } from './bybit';
import { CCXT_VENUES, CcxtFeed, ccxtFxRow, ccxtQuoteScale, isCcxtKind } from './ccxtFeed';
import { DerivFeed, derivRowSize, normalizeDerivSymbol } from './deriv';
import { BitgetFeed, CoinbaseFeed, DeribitFeed, EnergyFeed, HyperliquidFeed, KrakenFuturesFeed, OkxFeed } from './exchanges';
import { VestFeed, vestSymbol } from './vest';
import { normalizeWeltradeSymbol, WeltradeFeed, weltradeRowSize } from './weltrade';
import { BreakoutFeed, breakoutCoin, breakoutMarketOf } from './breakout';
import { MarketFeed } from './feed';
import { DexPoolFeed, DEXPOOL_DEFAULT_SYMBOL, dexPoolPrice, normalizeDexPoolSymbol } from './dexPool';
import { BitfinexFeed, BitmexFeed, PhemexFeed, WhitebitFeed } from './moreCrypto';
import { FinnhubFeed } from './finnhub';
import { futuresTick } from './futuresSpecs';
import { ApexBridgeFeed } from './ninjaBridge';
import { Mt5BridgeFeed } from './mt5Bridge';
import { AtasBridgeFeed } from './atasBridge';
import { DxFeedBridgeFeed } from './dxfeedBridge';
import { createAtasPresetFeed, isAtasPreset } from './atasPresets';
import { createVendorFeed, isVendorKind, VENDOR_DEFAULT_SYMBOL, vendorRowSize } from './vendors';
import { SpreadFeed } from './spread';
import { createVenueFeed, isVenueKind, VENUE_DEFAULT_SYMBOL } from './venue';
import { fxRowSize } from './venue/venueProfiles';
import { cachedPrice, cachedSymbol, rowSizeForPrice } from './symbols';
import { SyntheticFeed } from './synthetic';
import { resolveTradingViewSymbol, TradingViewNoSourceFeed, TradingViewPresetFeed } from './tradingview';

/**
 * DOM-free feed factory shared by the app (main.ts makeFeedFor) and scripts/feedHealth.ts.
 * Covers every network / composite / synthetic kind plus the Apex / ATAS bridge presets; the other local-bridge
 * kinds (NT8, MT5) and CSV stay in main.ts (they reuse the remembered bridge hello).
 */

/** Default symbol per kind that has a symbol picker. */
export const DEFAULT_SYMBOL: Record<string, string> = {
  lse: 'EUR_USD',
  weltrade: 'EURUSD_r',
  binance: 'BTCUSDT',
  bybit: 'BTCUSDT',
  okx: 'BTC-USDT-SWAP',
  bitget: 'BTCUSDT',
  coinbase: 'BTC-USD',
  kraken: 'PF_XBTUSD',
  deribit: 'BTC-PERPETUAL',
  hyperliquid: 'BTC',
  bitstamp: 'btcusd',
  bitfinex: 'tBTCUSD',
  bitmex: 'XBTUSD',
  phemex: 'BTCUSDT',
  whitebit: 'BTC_PERP',
  deriv: 'R_100',
  finnhub: 'AAPL',
  alpaca: 'SPY',
  oanda: OANDA_DEFAULT_SYMBOL,
  energy: 'xyz:CL',
  vest: 'GC-PERP',
  breakout: 'BTCUSD',
  tradingview: 'NYMEX:CL1!',
  apex: 'NQ',
  'fx-lmax': VENUE_DEFAULT_SYMBOL,
  'fx-cboefx': VENUE_DEFAULT_SYMBOL,
  'fx-multivenue': VENUE_DEFAULT_SYMBOL,
  // Any on-chain DEX pool, GeckoTerminal network slug + pool address (solana:…, eth:0x…, bsc:0x…, base:0x…).
  dexpool: DEXPOOL_DEFAULT_SYMBOL,
  ...Object.fromEntries(CCXT_VENUES.map((v) => [v.kind, v.symbol])),
};

export interface FeedKeys {
  finnhubKey?: string;
  alpacaKey?: string;
  alpacaSecret?: string;
}

export interface CreateFeedOptions {
  /** Footprint row size; 0/undefined = automatic. */
  rowSize?: number;
  keys?: FeedKeys;
  /** Deriv legacy app_id (empty = Deriv's public gateway, no app id needed). */
  derivAppId?: string;
  /** Synthetic demo speed (simulated seconds per real second). */
  speed?: number;
  /** The chart's own feed (single-session vendors such as Rithmic give it the session over panels and scanners). */
  primary?: boolean;
}

/** Symbol in the exact form the venue expects (case matters for Deriv and Bitstamp). */
export function normalizeSymbol(kind: string, raw: string): string {
  // MT5 symbol names are broker-specific and case-sensitive (EURUSD.m, XAUUSDm, US500.cash): kept verbatim.
  if (kind === 'mt5') return raw.trim() || 'MT5';
  // DEX pools: Solana (base58) pool addresses are case-sensitive — never upper-cased.
  if (kind === 'dexpool') return normalizeDexPoolSymbol(raw.trim() || DEFAULT_SYMBOL.dexpool);
  const s = raw.trim() || DEFAULT_SYMBOL[kind] || (isVendorKind(kind) ? VENDOR_DEFAULT_SYMBOL : 'BTCUSDT');
  if (kind === 'deriv') return normalizeDerivSymbol(s);
  if (kind === 'weltrade') return normalizeWeltradeSymbol(s);
  if (kind === 'oanda') return oandaInstrument(s);
  // Alpaca: stocks as typed, crypto as BASE/QUOTE (BTCUSD → BTC/USD), option contracts as OCC.
  if (kind === 'alpaca') return alpacaSymbol(s);
  if (kind === 'bitstamp') return normalizeBitstampPair(s);
  if (kind === 'bitfinex') return normalizeBitfinexPair(s);
  // Vest: Vest's own short names work too (NQ, ES, GC, QQQ, BTC, EUR).
  if (kind === 'vest') return vestSymbol(s);
  // Breakout Prop: its symbol (BTCUSD, S&P500, GOLD …) → the Hyperliquid coin that prices it (BTC, xyz:SP500 …).
  if (kind === 'breakout') return breakoutCoin(s);
  // Hyperliquid HIP-3 markets: lowercase dex prefix, uppercase asset ("xyz:CL").
  const dex = /^([a-z0-9]+):(.+)$/i.exec(s);
  if (dex && (kind === 'energy' || kind === 'hyperliquid')) return `${dex[1].toLowerCase()}:${dex[2].toUpperCase()}`;
  if (kind === 'energy') return `xyz:${s.toUpperCase()}`;
  // Hyperliquid quotes meme coins per 1000 units with a lowercase 'k' (kPEPE, kSHIB, kBONK …): KPEPE has no data.
  if (kind === 'hyperliquid') {
    const k = /^k(.+)$/i.exec(s);
    // Typed exactly (k + upper case) or a known k-asset in any case; 'kas' stays KAS.
    if (k && (/^k[A-Z0-9]/.test(s) || HL_K_ASSETS.has(k[1].toUpperCase()))) return `k${k[1].toUpperCase()}`;
  }
  // TradingView (NYMEX:CL1!) and CME roots are upper case; ! : . are kept verbatim.
  return s.toUpperCase();
}

/** Hyperliquid assets listed per 1000 units under a lowercase 'k' prefix (matched when typed in upper case). */
const HL_K_ASSETS = new Set(['PEPE', 'SHIB', 'BONK', 'FLOKI', 'LUNC', 'DOGS', 'NEIRO']);

/**
 * Bitfinex trading pairs carry a lowercase 't' prefix (tBTCUSD, tBTCF0:USTF0). Pairs are 3+3 letters or BASE:QUOTE,
 * so a leading lowercase 't' is the prefix only when an upper-case / digit pair follows it, when 6 letters follow
 * it (tbtcusd), or for a colon pair the live list does not already know with the 't' as part of the base.
 * 'trxusd' (TRX/USD) and 'tonusd' keep their first letter.
 */
function normalizeBitfinexPair(s: string): string {
  if (/^t[A-Z0-9]/.test(s)) return `t${s.slice(1).toUpperCase()}`;
  if (/^t[a-z0-9]{6}$/.test(s)) return `t${s.slice(1).toUpperCase()}`;
  if (/^t[a-z0-9]+:[a-z0-9]+$/i.test(s) && !cachedSymbol('bitfinex', `t${s.toUpperCase()}`)) return `t${s.slice(1).toUpperCase()}`;
  return `t${s.toUpperCase()}`;
}

/** Fallback row when no price is known: BTC / ETH defaults only when BTC / ETH is the BASE (not in ETHBTC). */
function fallbackCryptoRow(symbol: string): number {
  // Strip venue decoration: dex / exchange prefix, Kraken contract prefix, Bitfinex 't', CCXT ':SETTLE'.
  const s = symbol.replace(/^[a-z0-9]+:(?=.)/, '').replace(/^(PF|PI|FI|FF)_/i, '').replace(/^t(?=[A-Z0-9])/, '').replace(/:[A-Z0-9]+$/i, '');
  const pair = s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  // Crypto-quoted pairs (ETHBTC, SOL/ETH, XBT-quoted) trade far below 1: one small step instead of 5 / 0.5.
  if (/^[A-Z0-9]{2,}(BTC|XBT|ETH)$/.test(pair)) return 0.00001;
  if (/^W?(BTC|XBT)/.test(pair)) return 5;
  if (/^ETH/.test(pair)) return 0.5;
  return 0.01;
}

/** Automatic footprint row size for an instrument. */
/** Rough footprint row per Alpaca coin until a price is known (one row ≈ 0.005–0.01 % of price). */
const ALPACA_CRYPTO_ROW: Record<string, number> = { BTC: 5, ETH: 0.5, BCH: 0.1, AAVE: 0.1, MKR: 0.5, YFI: 5, SOL: 0.05, LTC: 0.05, LINK: 0.01, AVAX: 0.01, UNI: 0.005, DOT: 0.005, XRP: 0.0005, DOGE: 0.0001, SHIB: 1e-8, PEPE: 1e-9, USDT: 0.0001, USDC: 0.0001 };

export function autoRowSize(kind: string, symbol: string): number {
  if (kind === 'deriv') return derivRowSize(symbol, cachedSymbol('deriv', symbol)?.pip);
  if (kind === 'weltrade') return weltradeRowSize(symbol);
  if (kind === 'oanda') return oandaRowSize(symbol);
  // DEX pool: ~5 bp of the last known price (meme coins move several percent a bar; a finer row only adds empty rows).
  if (kind === 'dexpool') {
    const px = dexPoolPrice(symbol) ?? cachedPrice(kind, symbol);
    return px ? rowSizeForPrice(px * 8) : 0.01;
  }
  // Energy: the exchange-traded contract's own tick (CME CL/BZ 0.01, NG 0.001, HO 0.0001).
  if (kind === 'energy') return /NATGAS/.test(symbol) ? 0.001 : /:HO$/.test(symbol) ? 0.0001 : 0.01;
  if (kind === 'apex') return futuresTick(symbol) ?? 0.25;
  // Vest: the market's own minimum tick from exchangeInfo (gold 0.1, stocks 0.01, FX 0.00001), else from the price.
  if (kind === 'breakout') {
    const name = breakoutMarketOf(symbol)?.[0];
    const px = name ? cachedSymbol('breakout', name)?.last : undefined;
    if (px) return rowSizeForPrice(px);
    const rwa: Record<string, number> = { 'xyz:XYZ100': 2, 'xyz:SP500': 0.5, 'xyz:GOLD': 0.2, 'xyz:NATGAS': 0.001, 'xyz:COPPER': 0.0005 };
    return /^xyz:/.test(symbol) ? (rwa[symbol] ?? 0.01) : fallbackCryptoRow(symbol.replace(/^k(?=[A-Z])/, ''));
  }
  if (kind === 'vest') {
    const v = cachedSymbol('vest', symbol);
    // Price-based row (BTC 5, gold 0.2, EUR 0.00005) rounded up to a whole number of the market's ticks.
    if (v?.last && v.pip) return Number((Math.max(1, Math.round(rowSizeForPrice(v.last) / v.pip)) * v.pip).toPrecision(8));
    if (v?.pip) return v.pip;
    if (v?.last) return rowSizeForPrice(v.last);
    if (/^[A-Z0-9]+-PERP$/.test(symbol) && !/^(GC|CL|BZ|SI|HG|NG)-PERP$/.test(symbol)) return fallbackCryptoRow(symbol); // BTC 5, ETH 0.5
    return symbol === 'GC-PERP' ? 0.1 : /-USD-PERP$/.test(symbol) && /^(EUR|GBP|AUD|NZD|CAD|CHF|JPY)-/.test(symbol) ? 0.00001 : 0.01;
  }
  // MT5: the symbol's tick size from your Market Watch list (the bridge hello's tick size wins when it streams).
  if (kind === 'mt5') return cachedSymbol('mt5', symbol)?.pip ?? 0.25;
  // Institutional FX venues: 0.1 pip (third decimal for JPY pairs).
  if (isVenueKind(kind)) return fxRowSize(symbol);
  // ATAS: the bridge hello's tick size wins; until then the CME tick table for a typed futures root.
  if (kind === 'atas' || kind === 'dxfeed-bridge' || isAtasPreset(kind)) return futuresTick(symbol) ?? 0.25;
  // Brokers & data vendors: the CME tick of the root inside the vendor symbol (the vendor's own tick wins in the hello).
  if (isVendorKind(kind)) return vendorRowSize(kind, symbol);
  if (kind === 'tradingview') {
    const r = resolveTradingViewSymbol(symbol);
    if (r.row) return r.row;
    return r.kind === 'none' ? 0.01 : autoRowSize(r.kind, normalizeSymbol(r.kind, r.symbol));
  }
  // Currency pairs on a CCXT venue (Kraken FX): one pip, whatever the price.
  const fxRow = isCcxtKind(kind) ? ccxtFxRow(symbol) : undefined;
  if (fxRow) return fxRow;
  const px = cachedPrice(kind, symbol);
  if (px) return rowSizeForPrice(px);
  if (kind === 'finnhub' || kind === 'alpaca') {
    if (/^OANDA:.*JPY/i.test(symbol)) return 0.01;
    if (/^OANDA:XAU/i.test(symbol)) return 0.1;
    if (/^OANDA:/i.test(symbol)) return 0.0001;
    if (kind === 'alpaca' && alpacaClass(symbol) === 'crypto') return ALPACA_CRYPTO_ROW[symbol.split('/')[0].toUpperCase()] ?? 0.001;
    if (/BTC/i.test(symbol)) return 5;
    return 0.01; // US stocks / ETFs / option contracts: one cent
  }
  if (kind === 'bitstamp' && /^(eur|gbp|usd)(usd|eur|gbp)$/i.test(symbol)) return 0.0001;
  // CCXT KRW / JPY markets: prices ~1400× / 150× the USD price until the symbol list brings the real one.
  const scale = isCcxtKind(kind) ? ccxtQuoteScale(symbol) : 1;
  return fallbackCryptoRow(symbol) * scale;
}

export function createFeed(kind: string, rawSymbol: string, opts: CreateFeedOptions = {}): MarketFeed | undefined {
  const feed = buildFeed(kind, rawSymbol, opts);
  // Lets other modules ask which preset is running (e.g. the prop tracker checks feedKind === 'apex').
  if (feed && feed.feedKind === undefined) feed.feedKind = kind;
  return feed;
}

function buildFeed(kind: string, rawSymbol: string, opts: CreateFeedOptions): MarketFeed | undefined {
  const symbol = normalizeSymbol(kind, rawSymbol);
  const row = opts.rowSize && opts.rowSize > 0 ? opts.rowSize : autoRowSize(kind, symbol);
  const keys = opts.keys ?? {};
  // ATAS-routed presets (Rithmic, CQG… via ATAS) and the native broker / data-vendor connectors.
  if (isAtasPreset(kind)) return createAtasPresetFeed(kind, rawSymbol.trim() ? symbol : 'ATAS', row);
  if (isVendorKind(kind)) return createVendorFeed(kind, symbol, row, undefined, { primary: opts.primary });
  if (isVenueKind(kind)) return createVenueFeed(kind, symbol, row);
  if (isCcxtKind(kind)) return new CcxtFeed(kind, symbol, row);
  switch (kind) {
    case 'binance':
      return new BinanceFuturesFeed(symbol, row);
    case 'bybit':
      return new BybitLinearFeed(symbol, row);
    case 'okx':
      return new OkxFeed(symbol, row);
    case 'bitget':
      return new BitgetFeed(symbol, row);
    case 'coinbase':
      return new CoinbaseFeed(symbol, row);
    case 'kraken':
      return new KrakenFuturesFeed(symbol, row);
    case 'deribit':
      return new DeribitFeed(symbol, row);
    case 'hyperliquid':
      return new HyperliquidFeed(symbol, row);
    case 'energy':
      return new EnergyFeed(symbol, row);
    case 'vest':
      return new VestFeed(symbol, row);
    case 'weltrade':
      return new WeltradeFeed(symbol, row);
    case 'breakout':
      return new BreakoutFeed(symbol, row);
    case 'bitstamp':
      return new BitstampFeed(symbol, row);
    case 'bitfinex':
      return new BitfinexFeed(symbol, row);
    case 'bitmex':
      return new BitmexFeed(symbol, row);
    case 'phemex':
      return new PhemexFeed(symbol, row);
    case 'whitebit':
      return new WhitebitFeed(symbol, row);
    case 'dexpool':
      return new DexPoolFeed(symbol, row);
    case 'deriv':
      return new DerivFeed(symbol, row, { appId: opts.derivAppId || undefined });
    case 'finnhub':
      return new FinnhubFeed(symbol, keys.finnhubKey ?? '', row);
    case 'oanda':
      return new OandaFeed(symbol, row, desktopBrokerTransport());
    case 'alpaca':
      return new AlpacaIexFeed(symbol, keys.alpacaKey ?? '', keys.alpacaSecret ?? '', row);
    case 'apex':
      return new ApexBridgeFeed(symbol, row);
    case 'mt5':
      // Any MT5 symbol: the EA's chart symbol streams as before, others through the v3 data API (candles for scanners).
      return new Mt5BridgeFeed(symbol, row);
    case 'atas':
      // Label until the indicator's hello names the chart instrument (main.ts restarts the feed on it).
      return new AtasBridgeFeed(rawSymbol.trim() ? symbol : 'ATAS', row);
    case 'dxfeed-bridge':
      // Label until the bridge's hello names the dxFeed instrument (main.ts restarts the feed on it).
      return new DxFeedBridgeFeed(rawSymbol.trim() ? symbol : 'dxFeed', row);
    case 'tradingview': {
      const r = resolveTradingViewSymbol(symbol);
      if (r.kind === 'none') return new TradingViewNoSourceFeed(symbol, r);
      const inner = createFeed(r.kind, r.symbol, { ...opts, rowSize: row });
      return inner && new TradingViewPresetFeed(symbol, inner, r);
    }
    case 'multi':
      return new AggregateFeed(
        [
          { venue: 'Binance', feed: new BinanceFuturesFeed('BTCUSDT') },
          { venue: 'Bybit', feed: new BybitLinearFeed('BTCUSDT') },
          { venue: 'OKX', feed: new OkxFeed('BTC-USDT-SWAP') },
          { venue: 'Coinbase', feed: new CoinbaseFeed('BTC-USD') },
        ],
        { name: 'Multi-exchange BTC', symbol: 'BTC-MULTI', rowSizeHint: 5, tick: 0.5, alignBasis: true },
      );
    case 'multi-open':
      // Venues that are not region-blocked on common ISP filters: Deribit perp, Hyperliquid perp, Bitstamp spot.
      return new AggregateFeed(
        [
          { venue: 'Deribit', feed: new DeribitFeed('BTC-PERPETUAL') },
          { venue: 'Hyperliquid', feed: new HyperliquidFeed('BTC') },
          { venue: 'Bitstamp', feed: new BitstampFeed('btcusd') },
        ],
        { name: 'Multi-exchange BTC (open)', symbol: 'BTC-MULTI-OPEN', rowSizeHint: 5, tick: 0.5, alignBasis: true },
      );
    case 'spread':
      return new SpreadFeed(new BinanceFuturesFeed('BTCUSDT'), new BinanceFuturesFeed('ETHUSDT'), { k: 20, symbol: 'BTC-20xETH', rowSizeHint: 5 });
    case 'synthetic': {
      // Start the day before so the prior session's value area exists when the 09:30 window opens.
      const live = Date.UTC(2026, 0, 5, 13, 30); // 08:30 New York
      const backfill = 20.5 * 3600;
      return new SyntheticFeed({ seed: 7, speed: opts.speed ?? 60, startTs: live - backfill * 1000, backfillSeconds: backfill });
    }
    default:
      return undefined;
  }
}
