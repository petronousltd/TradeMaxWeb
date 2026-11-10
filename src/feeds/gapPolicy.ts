import { BinanceFuturesFeed } from './binance';
import { BybitLinearFeed } from './bybit';
import { CcxtFeed } from './ccxtFeed';
import { DerivFeed } from './deriv';
import { ExchangeFeed } from './exchanges';
import type { MarketFeed } from './feed';
import { MboReplayFeed } from './mbo';
import { ReplayFeed } from './replay';
import { SyntheticFeed } from './synthetic';
import { TradingViewPresetFeed } from './tradingview';
import { VenueReplayFeed } from './venue/venueFile';

const M = 60_000;
const H = 60 * M;

/** Longest quiet gap filled with flat bars on a market that never closes (crypto venues, Deriv synthetics). */
export const GAP_FILL_24_7_MS = 24 * H;
/**
 * Longest quiet gap filled on any other market: under an hour, so a thin market's empty minutes become flat
 * candles while the CME daily break (60 min), stock overnight and FX weekends stay gaps.
 */
export const GAP_FILL_SESSION_MS = 59 * M;

/** Deriv markets open 24/7: the synthetic indices (R_100, 1HZ100V, BOOM1000, JD10, stpRNG …) and crypto (cryBTCUSD). */
export function isDerivAlwaysOpen(symbol: string): boolean {
  return /^(R_\d+|1HZ\d+V|BOOM\d+N?|CRASH\d+N?|JD\d+|stpRNG\d*|RDBEAR|RDBULL|RB\d+|cry[A-Z]+)$/.test(symbol);
}

/** True when the feed's market trades around the clock (no session breaks to keep as gaps). */
export function isAlwaysOpen(feed: MarketFeed): boolean {
  if (feed instanceof TradingViewPresetFeed) return isAlwaysOpen(feed.inner);
  if (feed instanceof ExchangeFeed || feed instanceof BinanceFuturesFeed || feed instanceof BybitLinearFeed || feed instanceof CcxtFeed) return true;
  if (feed instanceof DerivFeed) return isDerivAlwaysOpen(feed.symbol);
  return false;
}

/**
 * True when the feed's prints are stamped with the real time (any network feed): the bar clock may open the next
 * candle from the wall clock before a print arrives. Replays and the sped-up demo run on their own clock.
 */
export function followsWallClock(feed: MarketFeed | undefined): boolean {
  if (!feed) return false;
  if (feed instanceof TradingViewPresetFeed) return followsWallClock(feed.inner);
  return !(feed instanceof SyntheticFeed || feed instanceof ReplayFeed || feed instanceof MboReplayFeed || feed instanceof VenueReplayFeed);
}

/** How long a quiet gap the chart fills with flat bars for this feed (see FootprintAggregator.fillGapMs). */
export function gapFillMs(feed: MarketFeed | undefined): number {
  if (!feed) return 0;
  return isAlwaysOpen(feed) ? GAP_FILL_24_7_MS : GAP_FILL_SESSION_MS;
}
