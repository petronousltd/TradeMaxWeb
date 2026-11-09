/**
 * Exchange tick sizes for common CME/ICE futures roots. Used for the automatic footprint row size of
 * futures-like feeds (TradingView "CME_MINI:ES1!", the Apex/NinjaTrader preset "NQ").
 */
export const FUTURES_TICK: Record<string, number> = {
  // Equity indices
  ES: 0.25,
  MES: 0.25,
  NQ: 0.25,
  MNQ: 0.25,
  YM: 1,
  MYM: 1,
  RTY: 0.1,
  M2K: 0.1,
  NKD: 5,
  // Energy
  CL: 0.01,
  MCL: 0.01,
  QM: 0.025,
  BZ: 0.01,
  NG: 0.001,
  QG: 0.005,
  HO: 0.0001,
  RB: 0.0001,
  // Metals
  GC: 0.1,
  MGC: 0.1,
  SI: 0.005,
  SIL: 0.005,
  HG: 0.0005,
  PL: 0.1,
  PA: 0.5,
  // Rates
  ZN: 0.015625,
  ZB: 0.03125,
  UB: 0.03125,
  ZF: 0.0078125,
  ZT: 0.00390625,
  // FX futures
  '6E': 0.00005,
  M6E: 0.0001,
  '6B': 0.0001,
  '6J': 0.0000005,
  '6A': 0.00005,
  '6C': 0.00005,
  '6S': 0.00005,
  '6N': 0.00005,
  M6A: 0.0001,
  DX: 0.005,
  // Equity index (more)
  EMD: 0.1,
  // Livestock
  LE: 0.025,
  GF: 0.025,
  HE: 0.025,
  // Grains
  ZC: 0.25,
  ZS: 0.25,
  ZW: 0.25,
  ZL: 0.01,
  ZM: 0.1,
  // Crypto futures (CME)
  BTC: 5,
  MBT: 5,
  ETH: 0.5,
  MET: 0.05,
};

/**
 * Futures root of a symbol in any of the common notations: "ES", "ESZ6", "ES 12-26" (NinjaTrader),
 * "ES=F", "ES1!" / "CME_MINI:ES1!" (TradingView), "MNQZ2026". Returns undefined if no known root.
 */
export function futuresRoot(symbol: string): string | undefined {
  let s = symbol.trim().toUpperCase();
  s = s.replace(/^[A-Z0-9_]+:/, ''); // TradingView exchange prefix
  s = s.replace(/=F$/, '').replace(/\d+!$/, '').replace(/\s+\d{2}-\d{2}$/, '');
  if (FUTURES_TICK[s] !== undefined) return s;
  // Contract month codes: ESZ6, ESZ26, MNQH2027.
  const m = /^([A-Z0-9]{1,4}?)[FGHJKMNQUVXZ]\d{1,4}$/.exec(s);
  if (m && FUTURES_TICK[m[1]] !== undefined) return m[1];
  return undefined;
}

/** Exchange tick size for a futures symbol, or undefined if the root is unknown. */
export function futuresTick(symbol: string): number | undefined {
  const r = futuresRoot(symbol);
  return r === undefined ? undefined : FUTURES_TICK[r];
}

/**
 * Contract point value (currency per 1.0 price move per contract) for the common CME Group roots, from the
 * exchange contract specifications (cmegroup.com product pages). Used when a data vendor does not send the
 * multiplier itself (IQFeed, dxFeed, Exante); IB's contract details multiplier wins when present.
 */
export const FUTURES_POINT_VALUE: Record<string, number> = {
  ES: 50,
  MES: 5,
  NQ: 20,
  MNQ: 2,
  YM: 5,
  MYM: 0.5,
  RTY: 50,
  M2K: 5,
  CL: 1000,
  MCL: 100,
  QM: 500,
  NG: 10000,
  QG: 2500,
  GC: 100,
  MGC: 10,
  SI: 5000,
  SIL: 1000,
  HG: 25000,
  ZN: 1000,
  ZB: 1000,
  ZF: 1000,
  ZT: 2000,
  '6E': 125000,
  EMD: 100,
  NKD: 5,
  HO: 42000,
  RB: 42000,
  PL: 50,
  PA: 100,
  '6B': 62500,
  '6J': 12500000,
  '6A': 100000,
  '6C': 100000,
  '6S': 125000,
  '6N': 100000,
  M6E: 12500,
  M6A: 10000,
  ZC: 50,
  ZW: 50,
  ZS: 50,
  ZM: 100,
  ZL: 600,
  LE: 400,
  GF: 500,
  HE: 400,
  MBT: 0.1,
  MET: 0.1,
};

/** Listing exchange (CME Group designated contract market) per root. */
export const FUTURES_EXCHANGE: Record<string, 'CME' | 'CBOT' | 'NYMEX' | 'COMEX'> = {
  ES: 'CME',
  MES: 'CME',
  NQ: 'CME',
  MNQ: 'CME',
  RTY: 'CME',
  M2K: 'CME',
  '6E': 'CME',
  YM: 'CBOT',
  MYM: 'CBOT',
  ZN: 'CBOT',
  ZB: 'CBOT',
  ZF: 'CBOT',
  ZT: 'CBOT',
  CL: 'NYMEX',
  MCL: 'NYMEX',
  QM: 'NYMEX',
  NG: 'NYMEX',
  QG: 'NYMEX',
  GC: 'COMEX',
  MGC: 'COMEX',
  SI: 'COMEX',
  SIL: 'COMEX',
  HG: 'COMEX',
};

/** Point value for a futures symbol, or undefined if the root is unknown. */
export function futuresPointValue(symbol: string): number | undefined {
  const r = futuresRoot(symbol);
  return r === undefined ? undefined : FUTURES_POINT_VALUE[r];
}
