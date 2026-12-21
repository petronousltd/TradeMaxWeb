import { MarketFeed } from '../feed';
import { desktopVendorTransport, VendorTransport } from './common';
import { DatabentoFeed } from './databento';
import { DxFeedFeed } from './dxlink';
import { ExanteFeed } from './exante';
import { IbFeed } from './ib';
import { IqFeedFeed } from './iqfeed';
import { LSE_PRESETS, LseFeed, lseRowSize } from './lse';
import { RithmicFeed } from './rithmic';
import { rootOfVendorSymbol, rootSpecs, VendorId, vendorPresets, vendorSymbol } from './vendorSymbols';

/**
 * Native broker / data-vendor connectors (incl. the direct Rithmic R | Protocol API client) ("Brokers & data vendors (your account)" in the feed menu).
 * Each kind maps to one stored connection (Tools → Connections). The dxFeed resellers are presets of the dxLink
 * client with their own endpoint + token slot.
 */
export interface VendorKind {
  kind: string;
  vendor: VendorId;
  label: string;
  group: 'broker' | 'data-vendor';
  /** Default endpoint for dxLink presets ('' = the user must enter the one their provider gave them). */
  defaultEndpoint?: string;
  notes: string;
}

export const VENDOR_KINDS: VendorKind[] = [
  {
    kind: 'ib',
    vendor: 'ib',
    label: 'Interactive Brokers (TWS / IB Gateway)',
    group: 'broker',
    notes: 'Your IB account via TWS / IB Gateway on this PC: tick-by-tick AllLast + BidAsk (side = quote rule), market depth, 1-min bars + historical ticks. Desktop app.',
  },
  {
    kind: 'exante',
    vendor: 'exante',
    label: 'Exante (HTTP API, your app id + key)',
    group: 'broker',
    notes: 'Exante HTTP API 3.0: trades + quote / depth streams (side = quote rule), OHLC and tick history. Desktop app.',
  },
  {
    kind: 'rithmic',
    vendor: 'rithmic',
    label: 'Rithmic (direct, R | Protocol API)',
    group: 'broker',
    notes: 'Your Rithmic login (broker / prop firm) via the R | Protocol API WebSocket: LastTrade with the exchange aggressor side, order book, 1-min bars + real trade history. "Rithmic Test" works now; production systems after Rithmic conformance. Desktop app.',
  },
  {
    kind: 'databento',
    vendor: 'databento',
    label: 'Databento (CME futures, your API key)',
    group: 'data-vendor',
    notes: 'Databento Live API (GLBX.MDP3 — CME, CBOT, NYMEX, COMEX): trades with the exchange aggressor side, MBP-10 depth, ohlcv-1m + trade history from the Historical API. Billed by Databento per usage, plus CME license fees for live data. Desktop app.',
  },
  {
    kind: 'databento:mbo',
    vendor: 'databento',
    label: 'Databento — MBO (order by order, Stops Tracker exact)',
    group: 'data-vendor',
    notes: 'Databento Live `mbo` (market by order, with the resting-book snapshot): every add / modify / cancel / fill with its order id, so Stops Tracker classifies stop orders exactly; the book is rebuilt from the orders. Heavier and pricier than MBP-10; same key and CME license as Databento. Desktop app.',
  },
  {
    kind: 'lse',
    vendor: 'lse',
    label: 'London Strategic Edge (forex, stocks, crypto, futures · your API key)',
    group: 'data-vendor',
    notes: 'London Strategic Edge v3: live ticks over its WebSocket (forex, US / UK / EU stocks, crypto, CME futures, indices, commodities) with bid / ask (side = quote rule, no depth), 1-minute candle history from its download API. Your own LSE key; the free plan allows 60 calls a minute. Data for your own use only (no redistribution). Desktop app or web server.',
  },
  {
    kind: 'iqfeed',
    vendor: 'iqfeed',
    label: 'IQFeed (DTN IQConnect on this PC)',
    group: 'data-vendor',
    notes: 'Your IQFeed subscription via IQConnect (127.0.0.1:5009 / 9200 / 9100): Level 1 trades with bid/ask at trade time (side = quote rule), Level 2 depth, HIX/HTX history. Desktop app.',
  },
  {
    kind: 'dxfeed',
    vendor: 'dxfeed',
    label: 'dxFeed (dxLink, your token)',
    group: 'data-vendor',
    defaultEndpoint: 'wss://demo.dxfeed.com/dxlink-ws',
    notes: 'dxLink WebSocket: TimeAndSale with the exchange aggressor side, Quote / Order book, Candle + TimeAndSale history. Desktop app.',
  },
  {
    kind: 'dxfeed:dfprime',
    vendor: 'dxfeed',
    label: 'DataFeed Prime (dxFeed / dxLink)',
    group: 'data-vendor',
    defaultEndpoint: '',
    notes: 'dxFeed data resold by DataFeed Prime: enter the dxLink endpoint + token they issued. Same dxLink client as dxFeed.',
  },
  {
    kind: 'dxfeed:dprimevu',
    vendor: 'dxfeed',
    label: 'DPrimeVU (dxFeed / dxLink)',
    group: 'data-vendor',
    defaultEndpoint: '',
    notes: 'dxFeed credentials issued by DPrimeVU: enter their dxLink endpoint + token.',
  },
  {
    kind: 'dxfeed:ttp',
    vendor: 'dxfeed',
    label: 'TheTradingPit dxFeed (dxLink)',
    group: 'data-vendor',
    defaultEndpoint: '',
    notes: 'dxFeed credentials issued by TheTradingPit: enter their dxLink endpoint + token.',
  },
];

export function vendorKind(kind: string): VendorKind | undefined {
  return VENDOR_KINDS.find((v) => v.kind === kind);
}

export function isVendorKind(kind: string): boolean {
  return vendorKind(kind) !== undefined;
}

/** Default picker symbol for every vendor kind. */
export const VENDOR_DEFAULT_SYMBOL = 'NQ';

/** Auto footprint row size: the CME tick of the root inside the (vendor) symbol. */
export function vendorRowSize(kind: string, symbol: string): number {
  const v = vendorKind(kind);
  if (v?.vendor === 'lse') return lseRowSize(symbol);
  const root = v ? vendorSymbol(v.vendor, symbol).root ?? rootOfVendorSymbol(symbol) : undefined;
  return rootSpecs(root).tickSize ?? 0.25;
}

/** Symbol-picker entries for a vendor kind. */
export function vendorPickerSymbols(kind: string): Array<{ symbol: string; name: string }> {
  const v = vendorKind(kind);
  if (v?.vendor === 'lse') return LSE_PRESETS.slice();
  return v ? vendorPresets(v.vendor) : [];
}

export function createVendorFeed(
  kind: string,
  symbol: string,
  rowSizeHint: number,
  transport: VendorTransport | undefined = desktopVendorTransport(),
  opts: { primary?: boolean } = {},
): MarketFeed | undefined {
  const v = vendorKind(kind);
  if (!v) return undefined;
  switch (v.vendor) {
    case 'ib':
      return new IbFeed(symbol, rowSizeHint, transport);
    case 'iqfeed':
      return new IqFeedFeed(symbol, rowSizeHint, transport);
    case 'exante':
      return new ExanteFeed(symbol, rowSizeHint, transport);
    case 'dxfeed':
      return new DxFeedFeed(kind, v.label, symbol, rowSizeHint, transport);
    case 'rithmic':
      return new RithmicFeed(symbol, rowSizeHint, transport, { primary: opts.primary });
    case 'databento':
      return new DatabentoFeed(kind, symbol, rowSizeHint, transport);
    case 'lse':
      return new LseFeed(symbol, rowSizeHint, transport);
  }
}

export { desktopVendorTransport, desktopVendorApi } from './common';
export { testIb } from './ib';
export { testIqFeed } from './iqfeed';
export { testDxFeed } from './dxlink';
export { testExante } from './exante';
export { listRithmicSystems, rithmicSessionBusy, testRithmic } from './rithmic';
export { testDatabento } from './databento';
export { testLse } from './lse';
