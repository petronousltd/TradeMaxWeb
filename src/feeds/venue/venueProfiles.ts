import { VenueId } from './normalize';

/**
 * FIX market-data dialect of each institutional FX venue. Host, port, CompIDs and the login always come from the
 * user's own onboarding with the venue (Tools → Connections); nothing here is a credential or a production address.
 *
 * Where a venue publishes no aggressor side on its prints, `aggressorTags` is empty and the normalisation layer infers
 * the side from that venue's own book (marked "inferred" on the data badge) — it is never presented as venue data.
 */
export interface VenueProfile {
  venue: Exclude<VenueId, 'file'>;
  /** Stored connection id in vendorNet.cjs. */
  vendor: string;
  /** Feed kind in the Feed menu. */
  kind: string;
  label: string;
  short: string;
  beginString: string;
  /** How the instrument is named in MarketDataRequest. */
  instrumentRef: 'symbol-slash' | 'symbol-plain' | 'securityId';
  /** SecurityIDSource (22) when instrumentRef = securityId. */
  securityIdSource?: string;
  /** Known venue instrument ids (securityId venues); other ids can be typed directly. */
  securityIds?: Record<string, string>;
  entryTypes: string[];
  /** MDUpdateType 265: 0 = full refresh each time, 1 = incremental. */
  updateType: 0 | 1;
  /** 'level' = aggregated price levels (L2); 'order' = individual entries keyed by MDEntryID (L3). */
  bookModel: 'level' | 'order';
  defaultDepth: number;
  /** Tags in an MDEntry that carry the trade's aggressor side, in order of preference. */
  aggressorTags: number[];
  logonExtra: Array<[number, string | number]>;
  /** MDEntryDate / MDEntryTime are New York wall-clock time (Cboe FX ticker) instead of UTC. */
  entryTimesNewYork?: boolean;
  /** What the user gets, in plain words (Feed menu notes / Connections help). */
  notes: string;
  setup: string;
}

export const VENUE_PROFILES: VenueProfile[] = [
  {
    // LMAX Global / Exchange FIX market data (LMAX FIX API FAQ, connectivity guide): FIX 4.4 over TLS on 443,
    // username in SenderCompID and 553, TargetCompID LMXBDM (demo) / LMXBLM (live), instruments by SecurityID with
    // SecurityIDSource 8, full refreshes (265=0) as 35=W, at most 20 levels. Prints are not documented on this feed,
    // so trade sides are never claimed as venue data here.
    venue: 'lmax',
    vendor: 'lmax',
    kind: 'fx-lmax',
    label: 'LMAX (FIX market data, your account)',
    short: 'LMAX',
    beginString: 'FIX.4.4',
    instrumentRef: 'securityId',
    securityIdSource: '8',
    entryTypes: ['0', '1'],
    updateType: 0,
    bookModel: 'level',
    defaultDepth: 10,
    aggressorTags: [],
    logonExtra: [],
    notes:
      'LMAX FIX 4.4 market data with your LMAX login: real LMAX order book (top of book up to 20 levels, per LMAX’s fees / volume tiers), one book of its own. Instrument = LMAX numeric SecurityID (e.g. 4001). LMAX trade prints are a separate, delayed product. Desktop app.',
    setup:
      'Demo: host fix-marketdata.london-demo.lmax.com, port 443, TLS on, SenderCompID = your LMAX username, TargetCompID LMXBDM. Live: the market-data host LMAX gives you (e.g. fix-md.lmaxtrader.com), TargetCompID LMXBLM. Symbol = the LMAX instrument id (shown in your LMAX platform / security list).',
  },
  {
    // Cboe FX FIX BookFeed (Hotspot FIX BookFeed spec 3.x): FIX 4.2, session over a cross-connect / extranet, symbols
    // like EUR/USD in tag 55, 264=0 full depth, book images as 35=W with NumberOfOrders (346) per level, ticker
    // (trade) messages as separate 35=W with MDEntryDate / MDEntryTime in New York time.
    venue: 'cboefx',
    vendor: 'cboefx',
    kind: 'fx-cboefx',
    label: 'Cboe FX (FIX BookFeed, your session)',
    short: 'Cboe FX',
    beginString: 'FIX.4.2',
    instrumentRef: 'symbol-slash',
    entryTypes: ['0', '1', '2'],
    updateType: 0,
    bookModel: 'level',
    defaultDepth: 0,
    aggressorTags: [54, 2446],
    logonExtra: [],
    entryTimesNewYork: true,
    notes:
      'Cboe FX FIX BookFeed with your Cboe market-data session: full-depth book with order counts per level, plus the ticker (trades). Needs Cboe connectivity (cross-connect / extranet). Desktop app.',
    setup:
      'Enter the host / IP and port Cboe issued for your BookFeed session, TLS off on a cross-connect, SenderCompID DATA_FIX_<your company id>, TargetCompID from Cboe (e.g. HSFX-FIX-BRIDGE), and your username / password.',
  },
];

export function venueProfile(kind: string): VenueProfile | undefined {
  return VENUE_PROFILES.find((p) => p.kind === kind);
}

const PAIR = /^([A-Z]{3})[/\-_ .]?([A-Z]{3})$/;

/** "EUR/USD=4001, GBP/USD=4002" (Tools → Connections) → { 'EUR/USD': '4001', … }. */
export function parseInstrumentMap(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (text ?? '').split(/[,;\n]/)) {
    const [k, v] = part.split('=').map((x) => x?.trim().toUpperCase());
    const m = k ? PAIR.exec(k) : null;
    if (m && v && /^[A-Z0-9._\-]{1,32}$/.test(v)) out[`${m[1]}/${m[2]}`] = v;
  }
  return out;
}

/**
 * Instrument fields for MarketDataRequest's NoRelatedSym entry, or undefined for an unknown instrument. `userMap`
 * is the user's own pair → venue id list (LMAX ids come from the user's LMAX platform / security list, never guessed).
 */
export function venueInstrument(p: VenueProfile, input: string, userMap: Record<string, string> = {}): { fields: Array<[number, string]> } | undefined {
  const raw = input.trim().toUpperCase();
  const m = PAIR.exec(raw);
  if (p.instrumentRef === 'securityId') {
    const pair = m ? `${m[1]}/${m[2]}` : '';
    const id = m ? userMap[pair] ?? p.securityIds?.[pair] : /^\d{1,12}$/.test(raw) ? raw : undefined;
    return id ? { fields: [[48, id], [22, p.securityIdSource ?? '8']] } : undefined;
  }
  if (!m) return raw && /^[A-Z0-9/._\-]{1,32}$/.test(raw) ? { fields: [[55, raw]] } : undefined;
  return { fields: [[55, p.instrumentRef === 'symbol-slash' ? `${m[1]}/${m[2]}` : `${m[1]}${m[2]}`]] };
}

/** Footprint row for an FX pair: 0.1 pip (fifth decimal; third for JPY crosses). */
export function fxRowSize(symbol: string): number {
  return /JPY/i.test(symbol) ? 0.001 : 0.00001;
}
