/**
 * Display names for assets across feeds (pure). Venues often list bare tickers (Binance BTCUSDT, Hyperliquid PEPE)
 * or generic names (Vest: "PLTR Perpetual Future"); this fills a readable name — "Palantir Technologies",
 * "Euro / US Dollar", "Gold", "Bitcoin" — wherever a list has none or only a generic one, so the symbol pickers,
 * scanners and the News asset list all show it. Names a venue already gives (Deriv, MT5 descriptions) are kept.
 *   lookup order follows the venue's category (commodities → indices → forex → crypto / stocks), so PL is Platinum on
 *   Vest's commodities tab; an unknown Vest listing falls back to the company in its logo URL.
 * Used by src/feeds/symbols.ts (fetchSymbols for every feed, and the Vest list).
 */
import type { SymbolInfo } from './symbols';

const STOCKS: Record<string, string> = {
  AAPL: 'Apple', AMD: 'Advanced Micro Devices', AMZN: 'Amazon', ANT: 'Anthropic (pre-IPO)', ASTS: 'AST SpaceMobile', AVGO: 'Broadcom',
  BABA: 'Alibaba Group', COIN: 'Coinbase', COST: 'Costco Wholesale', CRWV: 'CoreWeave', GOOGL: 'Alphabet (Google) A', GOOG: 'Alphabet (Google) C',
  HIMS: 'Hims & Hers Health', HOOD: 'Robinhood Markets', INTC: 'Intel', IREN: 'IREN (Iris Energy)', LLY: 'Eli Lilly', META: 'Meta Platforms',
  MSFT: 'Microsoft', MSTR: 'Strategy (MicroStrategy)', MU: 'Micron Technology', NBIS: 'Nebius Group', NFLX: 'Netflix', NOW: 'ServiceNow',
  NVDA: 'NVIDIA', ORCL: 'Oracle', PLTR: 'Palantir Technologies', SKHY: 'SK Hynix', SNDK: 'Sandisk', SPCX: 'SpaceX (pre-IPO)', TSLA: 'Tesla',
  TSM: 'Taiwan Semiconductor (TSMC)', JPM: 'JPMorgan Chase', V: 'Visa', MA: 'Mastercard', WMT: 'Walmart', XOM: 'Exxon Mobil', CVX: 'Chevron',
  BAC: 'Bank of America', DIS: 'Walt Disney', KO: 'Coca-Cola', PEP: 'PepsiCo', NKE: 'Nike', BA: 'Boeing', UBER: 'Uber Technologies',
  SHOP: 'Shopify', CRM: 'Salesforce', ADBE: 'Adobe', PYPL: 'PayPal', SMCI: 'Super Micro Computer', ARM: 'Arm Holdings', QCOM: 'Qualcomm',
  TXN: 'Texas Instruments', IBM: 'IBM', GS: 'Goldman Sachs', UNH: 'UnitedHealth Group', JNJ: 'Johnson & Johnson', PFE: 'Pfizer', MRK: 'Merck',
  ABNB: 'Airbnb', SNOW: 'Snowflake', RIVN: 'Rivian Automotive', LCID: 'Lucid Group', SOFI: 'SoFi Technologies', RDDT: 'Reddit', MRVL: 'Marvell Technology',
  ASML: 'ASML Holding', NVO: 'Novo Nordisk', BRKB: 'Berkshire Hathaway B', 'BRK.B': 'Berkshire Hathaway B', CSCO: 'Cisco', MCD: "McDonald's",
  SBUX: 'Starbucks', T: 'AT&T', VZ: 'Verizon', F: 'Ford Motor', GM: 'General Motors', CRCL: 'Circle Internet', RBLX: 'Roblox',
  MARA: 'MARA Holdings', RIOT: 'Riot Platforms', GME: 'GameStop', AMC: 'AMC Entertainment', DELL: 'Dell Technologies', PANW: 'Palo Alto Networks',
  CRWD: 'CrowdStrike', NET: 'Cloudflare', DDOG: 'Datadog', APP: 'AppLovin', OKLO: 'Oklo', RKLB: 'Rocket Lab', SPOT: 'Spotify', TTD: 'The Trade Desk',
  // ETFs
  SPY: 'SPDR S&P 500 ETF', QQQ: 'Invesco QQQ (Nasdaq-100 ETF)', IWM: 'iShares Russell 2000 ETF', DIA: 'SPDR Dow Jones ETF', SMH: 'VanEck Semiconductor ETF',
  GLD: 'SPDR Gold Shares', SLV: 'iShares Silver Trust', GDX: 'VanEck Gold Miners ETF', EWY: 'iShares MSCI South Korea ETF', TLT: 'iShares 20+ Year Treasury ETF',
  XLE: 'Energy Select Sector SPDR', XLF: 'Financial Select Sector SPDR', XLK: 'Technology Select Sector SPDR', ARKK: 'ARK Innovation ETF', USO: 'United States Oil Fund',
  VOO: 'Vanguard S&P 500 ETF', VTI: 'Vanguard Total Stock Market ETF', EEM: 'iShares MSCI Emerging Markets ETF', FXI: 'iShares China Large-Cap ETF',
  SOXL: 'Direxion Semiconductor Bull (3×)', SOXS: 'Direxion Semiconductor Bear (−3×)', IBIT: 'iShares Bitcoin Trust', TQQQ: 'ProShares UltraPro QQQ (3×)', SQQQ: 'ProShares UltraPro Short QQQ (−3×)',
};

const COMMODITIES: Record<string, string> = {
  GC: 'Gold', XAU: 'Gold', GOLD: 'Gold', SI: 'Silver', XAG: 'Silver', SILVER: 'Silver', PL: 'Platinum', XPT: 'Platinum', PA: 'Palladium', XPD: 'Palladium',
  HG: 'Copper', COPPER: 'Copper', CL: 'WTI Crude Oil', WTI: 'WTI Crude Oil', USOIL: 'WTI Crude Oil', BZ: 'Brent Crude Oil', BRENT: 'Brent Crude Oil',
  BRENTOIL: 'Brent Crude Oil', UKOIL: 'Brent Crude Oil', NG: 'Natural Gas', NATGAS: 'Natural Gas', HO: 'Heating Oil', RB: 'RBOB Gasoline',
  TTF: 'Dutch TTF Natural Gas', ZC: 'Corn', ZW: 'Wheat', ZS: 'Soybeans', KC: 'Coffee', CC: 'Cocoa', SB: 'Sugar', CT: 'Cotton', URANIUM: 'Uranium',
};

const INDICES: Record<string, string> = {
  NQ: 'Nasdaq-100', NDX: 'Nasdaq-100', US100: 'Nasdaq-100', NAS100: 'Nasdaq-100', MNQ: 'Micro Nasdaq-100', ES: 'S&P 500', SPX: 'S&P 500',
  US500: 'S&P 500', SPX500: 'S&P 500', MES: 'Micro S&P 500', YM: 'Dow Jones 30', DJI: 'Dow Jones 30', US30: 'Dow Jones 30', MYM: 'Micro Dow',
  RTY: 'Russell 2000', US2000: 'Russell 2000', M2K: 'Micro Russell 2000', DE40: 'DAX 40', GER40: 'DAX 40', DAX: 'DAX 40', UK100: 'FTSE 100',
  JP225: 'Nikkei 225', NIK225: 'Nikkei 225', HK50: 'Hang Seng 50', FR40: 'CAC 40', EU50: 'Euro Stoxx 50', AUS200: 'ASX 200', VIX: 'VIX volatility',
};

const CURRENCIES: Record<string, string> = {
  USD: 'US Dollar', EUR: 'Euro', GBP: 'British Pound', JPY: 'Japanese Yen', AUD: 'Australian Dollar', CAD: 'Canadian Dollar', CHF: 'Swiss Franc',
  NZD: 'New Zealand Dollar', CNH: 'Chinese Yuan (offshore)', CNY: 'Chinese Yuan', MXN: 'Mexican Peso', ZAR: 'South African Rand', SEK: 'Swedish Krona',
  NOK: 'Norwegian Krone', DKK: 'Danish Krone', SGD: 'Singapore Dollar', HKD: 'Hong Kong Dollar', TRY: 'Turkish Lira', PLN: 'Polish Zloty',
  KRW: 'South Korean Won', INR: 'Indian Rupee', BRL: 'Brazilian Real',
};

const CRYPTO: Record<string, string> = {
  BTC: 'Bitcoin', XBT: 'Bitcoin', ETH: 'Ethereum', SOL: 'Solana', XRP: 'XRP', BNB: 'BNB', DOGE: 'Dogecoin', ADA: 'Cardano', TRX: 'TRON',
  AVAX: 'Avalanche', LINK: 'Chainlink', DOT: 'Polkadot', MATIC: 'Polygon', POL: 'Polygon', LTC: 'Litecoin', BCH: 'Bitcoin Cash', SHIB: 'Shiba Inu',
  TON: 'Toncoin', NEAR: 'NEAR Protocol', APT: 'Aptos', SUI: 'Sui', ARB: 'Arbitrum', OP: 'Optimism', ATOM: 'Cosmos', ETC: 'Ethereum Classic',
  XLM: 'Stellar', FIL: 'Filecoin', HBAR: 'Hedera', ICP: 'Internet Computer', INJ: 'Injective', SEI: 'Sei', TIA: 'Celestia', UNI: 'Uniswap',
  AAVE: 'Aave', MKR: 'Maker', LDO: 'Lido DAO', PEPE: 'Pepe', WIF: 'dogwifhat', BONK: 'Bonk', FLOKI: 'Floki', HYPE: 'Hyperliquid', ENA: 'Ethena',
  WLD: 'Worldcoin', JUP: 'Jupiter', PYTH: 'Pyth Network', RNDR: 'Render', RENDER: 'Render', FET: 'Fetch.ai (ASI)', TAO: 'Bittensor', KAS: 'Kaspa',
  XMR: 'Monero', ALGO: 'Algorand', VET: 'VeChain', EGLD: 'MultiversX', SAND: 'The Sandbox', MANA: 'Decentraland', AXS: 'Axie Infinity',
  CRV: 'Curve DAO', GRT: 'The Graph', STX: 'Stacks', IMX: 'Immutable', RUNE: 'THORChain', TRUMP: 'Official Trump', XAUT: 'Tether Gold',
  PAXG: 'PAX Gold', ONDO: 'Ondo', ZEC: 'Zcash', DYDX: 'dYdX', GMX: 'GMX', PENDLE: 'Pendle', JTO: 'Jito', W: 'Wormhole', STRK: 'Starknet',
  ZK: 'ZKsync', BLUR: 'Blur', ORDI: 'ORDI', VIRTUAL: 'Virtuals Protocol', FARTCOIN: 'Fartcoin', POPCAT: 'Popcat', MOODENG: 'Moo Deng',
  PENGU: 'Pudgy Penguins', BERA: 'Berachain', S: 'Sonic', KAITO: 'Kaito', IP: 'Story', XPL: 'Plasma', PUMP: 'Pump.fun', LINEA: 'Linea',
  USDT: 'Tether', USDC: 'USD Coin', DAI: 'Dai', USDE: 'Ethena USDe', AR: 'Arweave', THETA: 'Theta Network', FTM: 'Fantom', EOS: 'EOS',
  XTZ: 'Tezos', NEO: 'NEO', IOTA: 'IOTA', CAKE: 'PancakeSwap', COMP: 'Compound', SNX: 'Synthetix', '1INCH': '1inch', ENS: 'Ethereum Name Service',
  WLFI: 'World Liberty Financial', PORTAL: 'Portal', VVV: 'Venice Token', LIT: 'Lighter', APE: 'ApeCoin', CHZ: 'Chiliz', GALA: 'Gala', FLOW: 'Flow', MINA: 'Mina', KSM: 'Kusama', ZRO: 'LayerZero', EIGEN: 'EigenLayer',
};

/** Feeds whose tickers are stocks / CFDs first (a crypto-named ticker there is a stock). */
const STOCK_VENUES = new Set(['vest', 'alpaca', 'finnhub', 'oanda', 'mt5', 'weltrade', 'tradingview']);

/** Ticker variants: 1000PEPE / kPEPE → PEPE (×1000), xyz:TSLA → TSLA (a stock on Hyperliquid's builder dexes). */
function clean(raw: string): { t: string; mult?: string; dex: boolean } {
  const trimmed = raw.trim();
  const dex = /^[A-Za-z0-9]+:/.test(trimmed);
  const noDex = trimmed.replace(/^[A-Za-z0-9]+:/, '');
  const t = noDex.toUpperCase();
  const m = /^(1000000|100000|10000|1000|k)(?=[A-Z])/.exec(noDex);
  if (m) {
    const rest = t.slice(m[1].length);
    if (CRYPTO[rest]) return { t: rest, mult: m[1] === 'k' ? '1000' : m[1], dex };
  }
  return { t, dex };
}

/** Readable name for a ticker, or undefined. `market` is the venue's category; `venue` the feed kind. */
export function assetName(base: string, quote = '', market = '', venue = ''): string | undefined {
  const { t, mult, dex } = clean(base);
  const q = quote.toUpperCase();
  const mk = market.toLowerCase();
  const fx = () => (CURRENCIES[t] && CURRENCIES[q] && t !== q ? `${CURRENCIES[t]} / ${CURRENCIES[q]}` : undefined);
  const order: Array<() => string | undefined> = [];
  if (/commod|metal|energ/.test(mk)) order.push(() => COMMODITIES[t]);
  if (/indic|index/.test(mk)) order.push(() => INDICES[t]);
  if (/forex|^fx|currenc/.test(mk)) order.push(fx);
  if (/crypto/.test(mk)) order.push(() => CRYPTO[t]);
  if (/stock|etf|equit|share/.test(mk) || dex || STOCK_VENUES.has(venue)) order.push(() => STOCKS[t], () => COMMODITIES[t], () => INDICES[t], fx, () => CRYPTO[t]);
  else order.push(() => CRYPTO[t], fx, () => STOCKS[t], () => COMMODITIES[t], () => INDICES[t]);
  for (const f of order) {
    const n = f();
    if (n) return mult ? `${n} (×${mult})` : n;
  }
  return undefined;
}

/** Company / asset from a TradingView-style logo URL (…/palantir--big.svg → "Palantir"); none for countries / coins. */
export function nameFromLogo(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const m = /\/([a-z0-9/-]+?)--big\.svg/i.exec(url);
  if (!m || /^(country|crypto|provider)\//i.test(m[1])) return undefined;
  const slug = m[1].split('/').pop() ?? '';
  if (!slug) return undefined;
  return slug
    .split('-')
    .filter(Boolean)
    .map((w) => (w === 'and' ? '&' : w.length <= 2 && w !== 'of' ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(' ');
}

/** A venue name that says nothing beyond the ticker ("PLTR Perpetual Future", "BTCUSDT", "PEPE"). */
export function genericName(name: string | undefined, s: Pick<SymbolInfo, 'symbol' | 'base'>): boolean {
  if (!name) return true;
  const k = (x: string) => x.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const n = k(name.replace(/\b(perpetual|perp|futures?|swap|contract)\b/gi, ''));
  const b = k(s.base.replace(/^[A-Za-z0-9]+:/, ''));
  return !n || n === k(s.symbol) || n === b || (n.startsWith(b) && /^(USD[TC]?|USD|EUR)?$/.test(n.slice(b.length)));
}

/** Fill readable names into a symbol list (keeps every name that already says more than the ticker). */
export function withNames(list: SymbolInfo[], venue = ''): SymbolInfo[] {
  return list.map((s) => {
    const dot = s.name?.indexOf(' · ') ?? -1;
    const head = dot >= 0 ? s.name!.slice(0, dot) : '';
    const cur = dot >= 0 ? s.name!.slice(dot + 3) : s.name;
    if (!genericName(cur, s)) return s;
    const n = assetName(s.base, s.quote, s.market ?? '', venue);
    if (!n) return s;
    return { ...s, name: head ? `${head} · ${n}` : n };
  });
}
