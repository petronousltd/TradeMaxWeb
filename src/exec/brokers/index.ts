/**
 * Registry of the direct broker-API trading connections (Tools → Connections → "Trade with your broker").
 * A connection trades on the feeds listed in its `feedKinds`; it is attached to the running feed when its
 * credentials are saved (see attachBrokerIfConfigured).
 */
import type { MarketFeed } from '../../feeds/feed';
import { attachBroker, desktopBrokerTransport, userBrokerTransport } from './attach';
import { IS_WEB } from '../../web/flags';
import type { BrokerKind, BrokerTransport } from './types';
import { DERIV_BROKER } from './deriv';
import { BINANCE_USDM_BROKER } from './binance';
import { BYBIT_BROKER } from './bybit';
import { OANDA_BROKER } from './oanda';
import { ALPACA_BROKER } from './alpaca';

export const BROKER_KINDS: BrokerKind[] = [DERIV_BROKER, BINANCE_USDM_BROKER, BYBIT_BROKER, OANDA_BROKER, ALPACA_BROKER];

export function brokerForFeed(feedKind: string): BrokerKind | undefined {
  return BROKER_KINDS.find((b) => b.feedKinds.includes(feedKind));
}

/** True when every secret of the stored settings is set (`has<Secret>` flags from the main process). */
export function hasCredentials(settings: Record<string, unknown>): boolean {
  const flags = Object.keys(settings).filter((k) => /^has[A-Z]/.test(k));
  return flags.length > 0 && flags.every((k) => settings[k] === true);
}

/**
 * Attaches the matching broker connection to `feed` when its credentials are saved. Resolves the broker label, or
 * undefined when nothing was attached (no broker for this feed, no keys, or not the desktop app).
 */
export async function attachBrokerIfConfigured(
  feed: MarketFeed,
  feedKind: string,
  o: { transport?: BrokerTransport; onStatus?: (level: 'info' | 'warn' | 'error', text: string) => void; web?: boolean } = {},
): Promise<string | undefined> {
  const kind = brokerForFeed(feedKind);
  // Web version: orders only ever use the signed-in user's OWN account (Alpaca), never the server's shared data keys.
  const web = o.web ?? IS_WEB;
  const own = web && kind?.broker === 'alpaca';
  if (web && !own && !o.transport) return undefined;
  const transport = o.transport ?? (own ? userBrokerTransport() : desktopBrokerTransport());
  if (!kind || !transport) return undefined;
  const settings: Record<string, unknown> = await transport.settings(kind.broker).catch(() => ({}));
  if (!hasCredentials(settings)) return undefined;
  const label = own ? `${kind.label} (your ${settings.environment === 'live' ? 'REAL-MONEY' : 'paper'} account)` : kind.label;
  return attachBroker(feed, kind, transport, { onStatus: o.onStatus, ownAccount: own }) ? label : undefined;
}

export type { BrokerAdapter, BrokerKind, BrokerTransport } from './types';
