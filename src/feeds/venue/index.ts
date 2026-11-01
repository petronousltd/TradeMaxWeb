import { BookSnapshot, Trade } from '../../core/types';
import { FeedBase, FeedStatus } from '../feed';
import { desktopVendorTransport, VendorTransport } from '../vendors/common';
import { FixVenueFeed } from './fixVenueFeed';
import { VenueBook } from './normalize';
import { fxRowSize, VENUE_PROFILES, venueProfile } from './venueProfiles';

/**
 * Multi-venue FX data model, top level:
 *
 *   LMAX · Cboe FX · EBS · LSEG (FIX)  ─┐
 *   venue history files (CSV)          ─┼→ normalisation (VenueStream: venue id, timestamps, original type kept)
 *                                       └→ one book per venue → footprint · delta · DOM · heatmap · profile
 *
 * `fx-multivenue` runs every configured venue for one pair: trades from all venues feed the footprint (each keeps its
 * venue and side source), while the DOM / heatmap show ONE venue's own book (the first live one, or the one picked in
 * the venue-liquidity window). The venues' books are compared side by side there, never merged into a fake
 * consolidated FX book.
 */

export const MULTI_VENUE_KIND = 'fx-multivenue';
export const VENUE_FILE_KIND = 'venue-file';
export const VENUE_DEFAULT_SYMBOL = 'EUR/USD';

export function isVenueKind(kind: string): boolean {
  return kind === MULTI_VENUE_KIND || !!venueProfile(kind);
}

export function createVenueFeed(kind: string, symbol: string, rowSize: number, transport: VendorTransport | undefined = desktopVendorTransport()): FeedBase | undefined {
  const p = venueProfile(kind);
  if (p) return new FixVenueFeed(p, symbol, rowSize || fxRowSize(symbol), transport);
  if (kind === MULTI_VENUE_KIND) return new MultiVenueFxFeed(symbol, rowSize || fxRowSize(symbol), transport);
  return undefined;
}

export interface VenueLeg {
  feed: FixVenueFeed;
  status: FeedStatus;
  detail?: string;
}

/** All configured venues for one pair (see the module comment). */
export class MultiVenueFxFeed extends FeedBase {
  readonly name = 'FX multi-venue (LMAX · Cboe FX · EBS · LSEG)';
  readonly hasDepth = true;
  readonly legs: VenueLeg[];
  /** Venue whose book drives the DOM / heatmap; undefined = first live venue. */
  bookVenue?: string;
  private readonly changeCbs: Array<() => void> = [];

  constructor(readonly symbol: string, readonly rowSizeHint: number, transport: VendorTransport | undefined) {
    super();
    this.feedKind = MULTI_VENUE_KIND;
    this.legs = VENUE_PROFILES.map((p) => ({ feed: new FixVenueFeed(p, symbol, rowSizeHint, transport), status: 'stopped' as FeedStatus }));
    for (const leg of this.legs) {
      leg.feed.onTrade((t: Trade) => this.emitTrade(t));
      leg.feed.onBook((b: BookSnapshot) => {
        if (leg.feed.profile.venue === this.activeBookVenue()) this.emitBook(b);
      });
      leg.feed.onStatus((s, d) => {
        leg.status = s;
        leg.detail = d;
        this.summarise();
      });
    }
  }

  /** Called when any leg's status changes (venue-liquidity window). */
  onChange(cb: () => void): void {
    this.changeCbs.push(cb);
  }

  activeBookVenue(): string | undefined {
    if (this.bookVenue && this.legs.some((l) => l.feed.profile.venue === this.bookVenue && l.status === 'live')) return this.bookVenue;
    return this.legs.find((l) => l.status === 'live')?.feed.profile.venue;
  }

  books(): VenueBook[] {
    return this.legs.filter((l) => l.status === 'live').map((l) => l.feed.stream.book);
  }

  private summarise(): void {
    const live = this.legs.filter((l) => l.status === 'live').map((l) => l.feed.profile.short);
    const trying = this.legs.filter((l) => l.status === 'connecting' || l.status === 'reconnecting');
    if (live.length) this.emitStatus('live', `${this.symbol} · live: ${live.join(', ')} · DOM / heatmap = ${this.activeBookVenue()?.toUpperCase()} book only`);
    else if (trying.length) this.emitStatus('connecting', `connecting ${trying.map((l) => l.feed.profile.short).join(', ')}…`);
    else this.emitStatus('error', `no venue connected — set up at least one in Tools → Connections (${this.legs.map((l) => `${l.feed.profile.short}: ${l.detail ?? l.status}`).join(' · ')})`);
    for (const cb of this.changeCbs) cb();
  }

  start(): void {
    for (const l of this.legs) l.feed.start();
  }

  stop(): void {
    for (const l of this.legs) l.feed.stop();
    this.emitStatus('stopped');
  }
}

export { VENUE_PROFILES, venueProfile } from './venueProfiles';
