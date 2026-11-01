import { autoQuoteToAccount, splitSymbol } from './tradeCalc';

/**
 * Point value (account-currency P&L per 1.0 price move per 1 unit of order size) for LIVE trading on a direct broker
 * link. The global risk setting is a futures point value (NQ = 2 …): on a broker API the order size is units / coins /
 * shares, so that setting would mis-size the $-risk gate and the daily-loss P&L. Where the symbol tells it:
 *  - the broker's own value (Deriv: size = stake → multiplier / price);
 *  - pairs BASE/QUOTE (FX, metals, CFDs, linear USDT perps): 1 quote unit per unit, converted to the account currency
 *    with the instrument's own price — 1 for quote = account (EUR_USD, BTCUSDT on a USDT / USD account), 1 ÷ price for
 *    base = account (USD_JPY on a USD account);
 *  - US stocks (Alpaca): 1 USD per share.
 * Otherwise (EUR_GBP on a USD account, unknown symbols) the user setting is the last resort, with a warning.
 */
export interface PointValueInfo {
  value: number;
  source: 'broker' | 'instrument' | 'setting';
  /** Shown to the user when the setting had to be used. */
  warning?: string;
}

export interface PointValueQuery {
  symbol: string;
  feedKind: string;
  /** Currency of the broker account (OANDA account currency, 'USDT' for Binance …). */
  accountCurrency?: string;
  price: number | undefined;
  /** The adapter's own point value at `price`, if it defines one. */
  broker?: number;
  /** The user's risk setting (futures point value). */
  setting: number;
}

/** Feeds whose symbols are US stocks quoted in USD per share. */
const STOCK_FEEDS = new Set(['alpaca']);

export function brokerPointValue(q: PointValueQuery): PointValueInfo {
  if (q.broker !== undefined && q.broker > 0) return { value: q.broker, source: 'broker' };
  const acct = (q.accountCurrency ?? '').trim().toUpperCase();
  const fallback = (why: string): PointValueInfo => ({
    value: q.setting,
    source: 'setting',
    warning: `point value of ${q.symbol} unknown (${why}) — using the risk setting ${q.setting} per 1.0 price move per unit. Check it: $-risk and daily-loss limits depend on it.`,
  });
  if (!acct) return fallback('the account currency is not reported');
  const { quote } = splitSymbol(q.symbol);
  if (!quote) {
    if (STOCK_FEEDS.has(q.feedKind) && (acct === 'USD' || acct === 'USDT')) return { value: 1, source: 'instrument' };
    return fallback('not a currency pair');
  }
  const price = q.price ?? NaN;
  const rate = autoQuoteToAccount(q.symbol, price, acct);
  if (rate !== undefined && rate > 0 && Number.isFinite(rate)) return { value: rate, source: 'instrument' };
  return fallback(`no ${quote} → ${acct} rate from the instrument itself`);
}
