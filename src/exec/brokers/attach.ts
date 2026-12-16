import { BridgeLink, isBridgeFeed } from '../../feeds/bridgeProtocol';
import type { MarketFeed } from '../../feeds/feed';
import { desktopVendorApi, desktopVendorTransport } from '../../feeds/vendors/common';
import type { BrokerAdapter, BrokerKind, BrokerRequest, BrokerTransport } from './types';

/**
 * Puts a broker adapter behind a BridgeLink of kind 'broker' on a running market-data feed. The feed keeps its own
 * data and history path (it is still a BinanceFeed / DerivFeed …); the Live panel finds the link through
 * `feed.bridge` (isBridgeFeed) and arms it like an NT8 / MT5 bridge. A data-only vendor feed (OANDA …) keeps its own
 * link (it carries the history) and the broker takes over that link's command channel. Returns the adapter, or
 * undefined when the feed already has a trading bridge (NT8 / MT5 / ATAS).
 */
export function attachBroker(
  feed: MarketFeed,
  kind: BrokerKind,
  transport: BrokerTransport,
  o: { onStatus?: (level: 'info' | 'warn' | 'error', text: string) => void; now?: () => number; ownAccount?: boolean } = {},
): BrokerAdapter | undefined {
  const existing = isBridgeFeed(feed) ? feed.bridge : undefined;
  if (existing && existing.kind !== 'vendor') return undefined;
  const adapter = kind.create();
  const sender = (line: string): boolean => {
    let cmd: unknown;
    try {
      cmd = JSON.parse(line);
    } catch {
      return false;
    }
    const t = (cmd as { t?: string }).t;
    if (t === 'ping' || t === 'resync' || t === 'accounts' || t === 'pong') return true; // nothing to do for an API broker
    try {
      return adapter.command(cmd as Parameters<BrokerAdapter['command']>[0]);
    } catch (e) {
      o.onStatus?.('error', `${kind.label}: ${String((e as Error)?.message ?? e)}`);
      return false;
    }
  };
  let link: BridgeLink;
  if (existing) {
    existing.setSender(sender);
    link = existing;
  } else {
    link = new BridgeLink('broker', sender);
    Object.defineProperty(feed, 'bridge', { value: link, configurable: true, enumerable: false });
  }
  link.ownAccount = !!o.ownAccount;
  let last: number | undefined;
  // Market data reaches a broker link through the feed, not the link: keep the link's data clock current so the
  // LIVE AUTO staleness watchdog (routing.ts tick) sees a live market.
  feed.onTrade((t) => {
    last = t.price;
    link.lastDataAt = (o.now ?? Date.now)();
  });
  (feed as MarketFeed & { broker?: BrokerAdapter }).broker = adapter;

  const start = feed.start.bind(feed);
  const stop = feed.stop.bind(feed);
  feed.start = () => {
    start();
    adapter.start({
      symbol: feed.symbol,
      transport,
      emit: (msg) => void link.handle(msg),
      status: (level, text) => {
        if (level === 'error') link.setConnected(false, text);
        o.onStatus?.(level, `${kind.label}: ${text}`);
      },
      lastPrice: () => last,
      now: o.now ?? Date.now,
    });
  };
  feed.stop = () => {
    adapter.stop();
    link.setConnected(false, 'stopped');
    stop();
  };
  return adapter;
}

interface UserBrokerApi {
  settings(broker: string): Promise<Record<string, string | number | boolean | undefined>>;
  request(broker: string, req: BrokerRequest): Promise<{ status: number; body: string }>;
}

/** The web version's per-user broker calls (electron/preload.cjs → server/userBroker.ts); undefined elsewhere. */
export function userBrokerApi(): (UserBrokerApi & { save(broker: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> }) | undefined {
  const api = desktopVendorApi() as { userBroker?: UserBrokerApi & { save(broker: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> } } | undefined;
  return api?.userBroker;
}

/**
 * Web version: the signed-in user's OWN broker account (keys saved in Trade → Your Alpaca account, kept on the server
 * per user, paper and real money apart). REST only: the Alpaca adapter polls fills and opens no stream.
 */
export function userBrokerTransport(api = userBrokerApi()): BrokerTransport | undefined {
  if (!api) return undefined;
  return {
    request: (broker, req) => api.request(broker, req).catch((e: unknown) => ({ status: 0, body: String((e as Error)?.message ?? e) })),
    open: () => {
      throw new Error('streams are not available for your own broker account in the web version');
    },
    settings: (broker) => api.settings(broker),
  };
}

/** Broker transport over the desktop main process (vendorNet broker modules). Undefined in a plain browser. */
export function desktopBrokerTransport(): BrokerTransport | undefined {
  const api = desktopVendorApi() as (ReturnType<typeof desktopVendorApi> & { brokerRequest?(broker: string, req: BrokerRequest): Promise<{ status: number; body: string }> }) | undefined;
  const vt = desktopVendorTransport();
  if (!api || !vt || !api.brokerRequest) return undefined;
  return {
    request: (broker, req) => api.brokerRequest!(broker, req),
    open: (broker, channel, h) => vt.open(broker, channel as Parameters<typeof vt.open>[1], h),
    settings: async (broker) => (vt.settings ? vt.settings(broker) : {}),
  };
}
