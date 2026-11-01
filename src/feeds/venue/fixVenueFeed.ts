import { BookLevel } from '../../core/types';
import { VendorConn, VendorFeed, VendorTransport } from '../vendors/common';
import { easternToUtc } from '../vendors/common';
import { bytesToFixText, FixMessage, FixSession, groupEntries, parseFixTime } from './fix';
import { LevelEvent, OrderEvent, SnapshotEvent, TradeEvent, VenueEvent, VenueStream } from './normalize';
import { parseInstrumentMap, VenueProfile, venueInstrument } from './venueProfiles';

/** MDEntry group members we read (FIX 4.4 plus the aggressor tags a profile names). */
const BASE_MEMBERS = [279, 285, 269, 278, 280, 55, 48, 22, 270, 15, 271, 272, 273, 346, 290, 1003, 54, 2446, 1057];

/**
 * One institutional FX venue over a FIX 4.4 market-data session (LMAX, Cboe FX, EBS, LSEG). The venue's dialect
 * (instrument ids, entry types, price-level vs order-level book, where the aggressor side is) comes from its
 * VenueProfile; every message goes through the normalisation layer (VenueStream: one book per venue, venue
 * identity / timestamps / original message type kept) before it reaches the analytics.
 *
 * The socket and credentials are in the main process (vendorNet.cjs + fixLogon.cjs); this class never sees a secret.
 */
export class FixVenueFeed extends VendorFeed {
  readonly stream: VenueStream;
  private conn?: VendorConn;
  private session?: FixSession;
  private reqId = 0;
  private bookTimer?: ReturnType<typeof setTimeout>;
  private readonly members: Set<number>;
  /** Level-mode deletes that only carry an entry id: id → [side, price]. */
  private readonly levelIds = new Map<string, ['bid' | 'ask', number]>();
  /** Last session-level message for the status line (no secrets: venue text only). */
  lastNotice = '';
  /** Raw message count by type, for the connection test and the data-quality panel. */
  readonly counts: Record<string, number> = {};

  constructor(
    readonly profile: VenueProfile,
    symbol: string,
    rowSizeHint: number,
    transport: VendorTransport | undefined,
  ) {
    super(profile.label, profile.kind, symbol, rowSizeHint, transport);
    this.stream = new VenueStream(profile.venue);
    this.members = new Set([...BASE_MEMBERS, ...profile.aggressorTags]);
  }

  protected setupHint(): string {
    return `Tools → Connections → ${this.profile.label}: host, port, CompIDs and login from your ${this.profile.short} onboarding.`;
  }

  protected connect(gen: number): void {
    const t = this.transport!;
    void (async () => {
      const s = (await t.settings?.(this.profile.vendor)) ?? {};
      if (gen !== this.gen) return;
      if (!s.host || !s.senderCompId || !s.targetCompId) return this.fatal(gen, `${this.profile.label}: not configured. ${this.setupHint()}`);
      if (!s.hasUsername || !s.hasPassword) return this.fatal(gen, `${this.profile.label}: username / password not saved. ${this.setupHint()}`);
      const inst = venueInstrument(this.profile, this.symbol, parseInstrumentMap(String(s.instruments ?? '')));
      if (!inst)
        return this.fatal(
          gen,
          this.profile.instrumentRef === 'securityId'
            ? `${this.profile.label}: no instrument id for "${this.symbol}". Type the ${this.profile.short} instrument id, or add "${this.symbol}=<id>" to the instrument list in Tools → Connections.`
            : `${this.profile.label}: unknown instrument "${this.symbol}" (use a pair like EUR/USD).`,
        );
      const session = new FixSession(
        {
          beginString: this.profile.beginString,
          senderCompId: String(s.senderCompId),
          targetCompId: String(s.targetCompId),
          senderSubId: s.senderSubId ? String(s.senderSubId) : undefined,
          targetSubId: s.targetSubId ? String(s.targetSubId) : undefined,
          heartBtIntSec: Number(s.heartBtInt) || 30,
          logonFields: [[553, '{{username}}'], [554, '{{password}}'], ...this.profile.logonExtra],
          resetOnLogon: true,
        },
        {
          send: (text) => this.conn?.write(text),
          onLoggedOn: () => {
            if (gen !== this.gen) return;
            this.subscribe(inst, Number(s.depth) || this.profile.defaultDepth);
            this.hello(gen, { exchange: this.profile.short, tickSize: this.rowSizeHint });
            this.history(gen, [], 60_000, 'open', []);
          },
          onAppMessage: (m) => this.onApp(gen, m),
          onDown: (reason, fatal) => (fatal ? this.fatal(gen, `${this.profile.label}: ${reason}`) : this.fail(gen, `${this.profile.label}: ${reason}`)),
        },
      );
      session.onGap = () => this.resubscribe();
      this.session = session;
      this.conn = t.open(this.profile.vendor, 'fix', {
        onData: (d) => {
          if (gen === this.gen) session.receive(typeof d === 'string' ? d : bytesToFixText(d));
        },
        onState: (st, detail) => {
          if (gen !== this.gen) return;
          if (st === 'open') session.logon();
          else this.fail(gen, `${this.profile.label}: connection ${st}${detail ? ` (${detail})` : ''}`);
        },
      });
    })().catch((e) => this.fail(gen, String((e as Error)?.message ?? e)));
  }

  protected disconnect(): void {
    clearTimeout(this.bookTimer);
    this.bookTimer = undefined;
    try {
      this.session?.logout();
    } catch {}
    this.session?.dispose();
    this.session = undefined;
    this.conn?.close();
    this.conn = undefined;
  }

  private currentInst?: { fields: Array<[number, string]> };
  private currentDepth = 0;

  private activeReqId?: string;

  private request(id: string, kind: 1 | 2, inst: { fields: Array<[number, string]> }, depth: number): void {
    this.session?.send('V', [
      [262, id],
      [263, kind], // 1 = snapshot + updates, 2 = unsubscribe
      [264, depth],
      [265, this.profile.updateType],
      [267, this.profile.entryTypes.length],
      ...this.profile.entryTypes.map((e): [number, string] => [269, e]),
      [146, 1],
      ...inst.fields,
    ]);
  }

  private subscribe(inst: { fields: Array<[number, string]> }, depth: number): void {
    this.currentInst = inst;
    this.currentDepth = depth;
    const id = `TM${Date.now().toString(36)}${++this.reqId}`;
    this.activeReqId = id;
    this.request(id, 1, inst, depth);
  }

  /** Sequence gap: our book may be stale → cancel the old request (else the venue streams it twice) and ask
   *  for a fresh snapshot, which resets the book; order ids from the old stream no longer apply. */
  private resubscribe(): void {
    if (!this.currentInst || !this.session?.isLoggedOn) return;
    if (this.activeReqId) this.request(this.activeReqId, 2, this.currentInst, this.currentDepth);
    this.levelIds.clear();
    this.subscribe(this.currentInst, this.currentDepth);
  }

  private onApp(gen: number, m: FixMessage): void {
    if (gen !== this.gen) return;
    this.counts[m.type] = (this.counts[m.type] ?? 0) + 1;
    const now = Date.now();
    switch (m.type) {
      case 'W':
        for (const e of parseSnapshot(m, this.profile, this.members, now)) this.apply(gen, e);
        return;
      case 'X':
        for (const e of this.parseIncremental(m, now)) this.apply(gen, e);
        return;
      case 'Y':
        // MarketDataRequestReject: 281 reason, 58 text.
        return this.fatal(gen, `${this.profile.label}: market data request rejected (${m.get(58) ?? `reason ${m.get(281) ?? '?'}`}) — check the instrument and your data entitlements.`);
      case '3':
      case 'j':
        this.lastNotice = `${m.type === '3' ? 'Reject' : 'Business reject'}: ${m.get(58) ?? `ref tag ${m.get(371) ?? '?'}`}`;
        this.emitStatus('live', `${this.profile.label} · ${this.symbol} · ${this.lastNotice}`);
        return;
    }
  }

  private apply(gen: number, e: VenueEvent): void {
    const t = this.stream.push(e);
    if (t) this.trade(gen, t);
    else if (!this.bookTimer)
      // Coalesce bursts of book updates into one snapshot per 100 ms.
      this.bookTimer = setTimeout(() => {
        this.bookTimer = undefined;
        this.book(gen, this.stream.book.snapshot(Math.max(10, this.currentDepth || 10)));
      }, 100);
  }

  private parseIncremental(m: FixMessage, now: number): VenueEvent[] {
    const out: VenueEvent[] = [];
    const venue = this.profile.venue;
    for (const g of groupEntries(m, 268, 279, this.members)) {
      const action = g.get(279);
      const type = g.get(269);
      const price = Number(g.get(270));
      const size = Number(g.get(271));
      const tsVenue = entryTime(g, m, this.profile);
      const base = { venue, instrument: this.symbol, tsVenue, tsRecv: now, source: `FIX:X/${action ?? '?'}` };
      if (isTradeEntry(type, g)) {
        if (action === '0' || action === undefined) out.push(tradeEvent(base, g, price, size, this.profile));
        continue;
      }
      if (type !== '0' && type !== '1') continue;
      const side = type === '0' ? 'bid' : 'ask';
      const id = g.get(278);
      if (this.profile.bookModel === 'order' && id) {
        const act = action === '2' ? 'delete' : action === '1' ? 'change' : 'add';
        out.push({ ...base, kind: 'order', action: act, id, side, price, size: act === 'delete' ? 0 : size } satisfies OrderEvent);
        continue;
      }
      let p = price;
      if (action === '2' && !Number.isFinite(p) && id) p = this.levelIds.get(id)?.[1] ?? NaN;
      if (!Number.isFinite(p)) continue;
      if (id) {
        if (action === '2') this.levelIds.delete(id);
        else this.levelIds.set(id, [side, p]);
      }
      const orders = Number(g.get(346));
      out.push({ ...base, kind: 'level', side, price: p, size: action === '2' ? 0 : size, orders: Number.isFinite(orders) ? orders : undefined } satisfies LevelEvent);
    }
    return out;
  }
}

/**
 * Tools → Connections → Test: opens the venue session, logs on (credentials filled in by the main process) and logs
 * out again. No market data is requested. Resolves a plain-language result.
 */
export function testFixVenue(transport: VendorTransport, profile: VenueProfile): Promise<string> {
  return new Promise((resolve) => {
    void (async () => {
      const s = (await transport.settings?.(profile.vendor)) ?? {};
      if (!s.host) return resolve(`No host saved. ${profile.setup}`);
      if (!s.senderCompId || !s.targetCompId) return resolve('SenderCompID / TargetCompID not saved.');
      if (!s.hasUsername || !s.hasPassword) return resolve('Username / password not saved.');
      let done = false;
      let conn: VendorConn | undefined;
      const finish = (msg: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        session.dispose();
        conn?.close();
        resolve(msg);
      };
      const timer = setTimeout(() => finish(`No logon answer from ${s.host}:${s.port} in 20 s (network / firewall / cross-connect, or wrong port).`), 20_000);
      const session = new FixSession(
        {
          beginString: profile.beginString,
          senderCompId: String(s.senderCompId),
          targetCompId: String(s.targetCompId),
          senderSubId: s.senderSubId ? String(s.senderSubId) : undefined,
          targetSubId: s.targetSubId ? String(s.targetSubId) : undefined,
          heartBtIntSec: Number(s.heartBtInt) || 30,
          logonFields: [[553, '{{username}}'], [554, '{{password}}'], ...profile.logonExtra],
          resetOnLogon: true,
        },
        {
          send: (text) => conn?.write(text),
          onLoggedOn: () => {
            session.logout('connection test');
            finish(`✓ ${profile.short} accepted the logon (${s.host}:${s.port}, ${s.tls ? 'TLS' : 'plain TCP'}). Pick it in Home → Feed.`);
          },
          onAppMessage: (m) => {
            if (m.type === '3') finish(`${profile.short} rejected the logon message: ${m.get(58) ?? `tag ${m.get(371) ?? '?'}`}`);
          },
          onDown: (reason) => finish(`${profile.short}: ${reason}`),
        },
      );
      conn = transport.open(profile.vendor, 'fix', {
        onData: (d) => session.receive(typeof d === 'string' ? d : bytesToFixText(d)),
        onState: (st, detail) => {
          if (st === 'open') session.logon();
          else finish(`Connection ${st}${detail ? `: ${detail}` : ''}`);
        },
      });
    })().catch((e) => resolve(String((e as Error)?.message ?? e)));
  });
}

function tradeEvent(base: Omit<TradeEvent, 'kind' | 'price' | 'size'>, g: Map<number, string>, price: number, size: number, p: VenueProfile): TradeEvent {
  const side = aggressorSide(g, p);
  const code = g.get(269);
  return { ...base, kind: 'trade', price, size, side, id: g.get(1003) ?? g.get(278), sideCode: !side && code !== '2' ? code : undefined };
}

/** A print: MDEntryType 2, or (Cboe FX ticker) a non-book entry type stamped with a trade date / time. */
function isTradeEntry(type: string | undefined, g: Map<number, string>): boolean {
  return type === '2' || (type !== '0' && type !== '1' && type !== undefined && (g.has(273) || g.has(272)));
}

/**
 * Venue time of one MDEntry. FIX says UTC; the Cboe FX ticker uses New York wall-clock time with MDEntryDate = the
 * FX trade date (17:00 New York to 17:00), so a time at or after 17:00 belongs to the calendar day before.
 */
export function entryTime(g: Map<number, string>, m: FixMessage, p: VenueProfile): number {
  const time = g.get(273);
  const date = g.get(272);
  if (!p.entryTimesNewYork || !time || !date) return parseFixTime(time ?? m.get(52), date);
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/.exec(time);
  if (!d || !t) return parseFixTime(m.get(52));
  const day = new Date(Date.UTC(+d[1], +d[2] - 1, +d[3] - (+t[1] >= 17 ? 1 : 0)));
  const ms = t[4] ? Math.floor(Number(`0.${t[4]}`) * 1000) : 0;
  return easternToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), +t[1], +t[2], +t[3], ms);
}

/** Aggressor side from the profile's tags: 2446 AggressorSide (1 buy / 2 sell), 54 Side (1 / 2), or none. */
export function aggressorSide(g: Map<number, string>, p: VenueProfile): 'buy' | 'sell' | undefined {
  for (const tag of p.aggressorTags) {
    const v = g.get(tag);
    if (v === '1' || v === 'B') return 'buy';
    if (v === '2' || v === 'S') return 'sell';
  }
  return undefined;
}

/** MarketDataSnapshotFullRefresh (W) → one snapshot event (+ order adds in order mode, + trades). */
export function parseSnapshot(m: FixMessage, profile: VenueProfile, members: Set<number>, now: number): VenueEvent[] {
  const venue = profile.venue;
  const instrument = m.get(55) ?? m.get(48) ?? '';
  const tsVenue = parseFixTime(m.get(52));
  const base = { venue, instrument, tsVenue, tsRecv: now, source: 'FIX:W' };
  const bids = new Map<number, number>();
  const asks = new Map<number, number>();
  const bidN = new Map<number, number>();
  const askN = new Map<number, number>();
  const orders: OrderEvent[] = [];
  const trades: TradeEvent[] = [];
  for (const g of groupEntries(m, 268, 269, members)) {
    const type = g.get(269);
    const price = Number(g.get(270));
    const size = Number(g.get(271));
    if (!Number.isFinite(price)) continue;
    if (isTradeEntry(type, g)) {
      trades.push(tradeEvent({ ...base, tsVenue: entryTime(g, m, profile) }, g, price, size, profile));
      continue;
    }
    if (type !== '0' && type !== '1') continue;
    const side = type === '0' ? 'bid' : 'ask';
    const id = g.get(278);
    if (profile.bookModel === 'order' && id) {
      orders.push({ ...base, kind: 'order', action: 'add', id, side, price, size });
      continue;
    }
    const lv = side === 'bid' ? bids : asks;
    lv.set(price, (lv.get(price) ?? 0) + (size > 0 ? size : 0));
    const n = Number(g.get(346));
    if (Number.isFinite(n)) (side === 'bid' ? bidN : askN).set(price, n);
  }
  const b = [...bids].sort((x, y) => y[0] - x[0]) as BookLevel[];
  const a = [...asks].sort((x, y) => x[0] - y[0]) as BookLevel[];
  // A ticker-only message (Cboe FX sends trades and book in separate 35=W) must not wipe the book; a W with no
  // entries at all is a real empty book (LMAX sends 268=0 while an instrument is suspended).
  const bookEntries = bids.size + asks.size + orders.length;
  if (!bookEntries && trades.length) return trades;
  const snap: SnapshotEvent = {
    ...base,
    kind: 'snapshot',
    bids: b,
    asks: a,
    bidOrders: bidN.size ? b.map(([p]) => bidN.get(p) ?? 0) : undefined,
    askOrders: askN.size ? a.map(([p]) => askN.get(p) ?? 0) : undefined,
  };
  return [snap, ...orders, ...trades];
}
