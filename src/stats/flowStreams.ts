/**
 * Flow Globe data: live public trade streams from major venues (no keys), normalised, plus the rolling stats the
 * globe and its panel show. Pure parsers are exported for tests; FlowHub owns the sockets.
 *
 * Venue coordinates are the matching-engine region where it is publicly known (e.g. Binance: AWS Tokyo,
 * Coinbase: AWS N. Virginia, Deribit / Bitstamp: Equinix LD4 London), otherwise the HQ city. Approximate.
 * Exchange sessions use each exchange's regular hours in its own time zone; public holidays are not included.
 */
import { ReconnectingSocket } from '../feeds/feed';

/** Base coin symbol, e.g. 'BTC'. Any symbol listed against USDT / USD works where the venue lists it. */
export type Asset = string;
export const ASSETS: Asset[] = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'ADA', 'AVAX', 'LINK', 'LTC', 'TON', 'SUI', 'PEPE', 'TRX'];
/** Base coin of a venue symbol: 'BTCUSDT', 'BTC-USD', 'BTC/USD', 'live_trades_btcusd', 'BTC-PERPETUAL', 'BTC-27DEC26-100000-C' → 'BTC'. */
export function baseOf(sym: string): string {
  let s = String(sym).toUpperCase().replace(/^LIVE_TRADES_/, '');
  s = s.split(/[-/_]/)[0];
  return s.replace(/(USDT|USDC|USD)$/, '') || s;
}
/** Deribit lists BTC and ETH inverse perpetuals and options. */
export const DERIBIT_ASSETS: Asset[] = ['BTC', 'ETH'];
export type VenueId = 'binance' | 'coinbase' | 'okx' | 'bybit' | 'kraken' | 'bitstamp' | 'deribit';
export type Side = 'buy' | 'sell';
/** Spot, perpetual futures or options. */
export type Market = 'spot' | 'perp' | 'options';
export const MARKETS: [Market, string][] = [['spot', 'Spot'], ['perp', 'Perps'], ['options', 'Options']];

export interface Venue {
  id: VenueId;
  name: string;
  lat: number;
  lon: number;
  where: string;
  color: string;
}
export const VENUES: Venue[] = [
  { id: 'binance', name: 'Binance', lat: 35.68, lon: 139.77, where: 'AWS Tokyo', color: '#f0b90b' },
  { id: 'coinbase', name: 'Coinbase', lat: 38.95, lon: -77.45, where: 'AWS N. Virginia', color: '#3d7bff' },
  { id: 'okx', name: 'OKX', lat: 22.3, lon: 114.17, where: 'Hong Kong', color: '#e6e6e6' },
  { id: 'bybit', name: 'Bybit', lat: 1.35, lon: 103.82, where: 'AWS Singapore', color: '#f7a600' },
  { id: 'kraken', name: 'Kraken', lat: 37.77, lon: -122.42, where: 'San Francisco', color: '#8d5cff' },
  { id: 'bitstamp', name: 'Bitstamp', lat: 51.51, lon: -0.13, where: 'London', color: '#21c37a' },
  { id: 'deribit', name: 'Deribit', lat: 51.52, lon: -0.62, where: 'Equinix LD4', color: '#26d8d0' },
];
export const venueOf = (id: VenueId) => VENUES.find((v) => v.id === id)!;
const VENUE_IDS: Record<string, true> = Object.fromEntries(VENUES.map((v) => [v.id, true]));

export interface Exchange {
  id: string;
  name: string;
  city: string;
  lat: number;
  lon: number;
  tz: string;
  /** Regular sessions, local "HH:MM-HH:MM". */
  sessions: string[];
  /** Trading weekdays (0 = Sunday). */
  days: number[];
}
const MF = [1, 2, 3, 4, 5];
export const EXCHANGES: Exchange[] = [
  { id: 'nyse', name: 'NYSE / Nasdaq', city: 'New York', lat: 40.71, lon: -74.01, tz: 'America/New_York', sessions: ['09:30-16:00'], days: MF },
  { id: 'cme', name: 'CME Globex', city: 'Aurora IL', lat: 41.76, lon: -88.32, tz: 'America/Chicago', sessions: ['00:00-16:00', '17:00-24:00'], days: MF },
  { id: 'tsx', name: 'TSX', city: 'Toronto', lat: 43.65, lon: -79.38, tz: 'America/Toronto', sessions: ['09:30-16:00'], days: MF },
  { id: 'b3', name: 'B3', city: 'São Paulo', lat: -23.55, lon: -46.63, tz: 'America/Sao_Paulo', sessions: ['10:00-17:00'], days: MF },
  { id: 'lse', name: 'LSE', city: 'London', lat: 51.51, lon: -0.09, tz: 'Europe/London', sessions: ['08:00-16:30'], days: MF },
  { id: 'xetra', name: 'Xetra / Eurex', city: 'Frankfurt', lat: 50.11, lon: 8.68, tz: 'Europe/Berlin', sessions: ['09:00-17:30'], days: MF },
  { id: 'jse', name: 'JSE', city: 'Johannesburg', lat: -26.2, lon: 28.05, tz: 'Africa/Johannesburg', sessions: ['09:00-17:00'], days: MF },
  { id: 'tadawul', name: 'Tadawul', city: 'Riyadh', lat: 24.71, lon: 46.68, tz: 'Asia/Riyadh', sessions: ['10:00-15:00'], days: [0, 1, 2, 3, 4] },
  { id: 'nse', name: 'NSE', city: 'Mumbai', lat: 19.08, lon: 72.88, tz: 'Asia/Kolkata', sessions: ['09:15-15:30'], days: MF },
  { id: 'sgx', name: 'SGX', city: 'Singapore', lat: 1.28, lon: 103.85, tz: 'Asia/Singapore', sessions: ['09:00-12:00', '13:00-17:00'], days: MF },
  { id: 'hkex', name: 'HKEX', city: 'Hong Kong', lat: 22.28, lon: 114.16, tz: 'Asia/Hong_Kong', sessions: ['09:30-12:00', '13:00-16:00'], days: MF },
  { id: 'sse', name: 'SSE', city: 'Shanghai', lat: 31.23, lon: 121.47, tz: 'Asia/Shanghai', sessions: ['09:30-11:30', '13:00-15:00'], days: MF },
  { id: 'jpx', name: 'JPX', city: 'Tokyo', lat: 35.68, lon: 139.76, tz: 'Asia/Tokyo', sessions: ['09:00-11:30', '12:30-15:30'], days: MF },
  { id: 'asx', name: 'ASX', city: 'Sydney', lat: -33.87, lon: 151.21, tz: 'Australia/Sydney', sessions: ['10:00-16:00'], days: MF },
];

/** Local weekday and minutes since midnight in a time zone. */
export function localClock(tz: string, now = Date.now()): { day: number; min: number } {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { day, min: Number(get('hour')) * 60 + Number(get('minute')) };
}
const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** Is the exchange in a regular session now? (CME: Sunday 17:00 opens the week.) */
export function isOpen(x: Exchange, now = Date.now()): boolean {
  const { day, min } = localClock(x.tz, now);
  if (x.id === 'cme' && day === 0) return min >= 17 * 60;
  if (x.id === 'cme' && day === 5) return min < 16 * 60;
  if (!x.days.includes(day)) return false;
  return x.sessions.some((s) => {
    const [a, b] = s.split('-');
    return min >= toMin(a) && min < toMin(b);
  });
}

/** Sub-solar point (degrees) for day/night shading; accurate to ~1°. */
export function subSolar(now = Date.now()): { lat: number; lon: number } {
  const d = now / 86400000 - 10957.5; // days since J2000
  const g = ((357.529 + 0.98560028 * d) * Math.PI) / 180;
  const q = 280.459 + 0.98564736 * d;
  const L = ((q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * Math.PI) / 180;
  const e = ((23.439 - 0.00000036 * d) * Math.PI) / 180;
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  let eqt = ((q * Math.PI) / 180 - ra) % (2 * Math.PI); // equation of time, rad
  if (eqt > Math.PI) eqt -= 2 * Math.PI;
  if (eqt < -Math.PI) eqt += 2 * Math.PI;
  const utcH = (now % 86400000) / 3600000;
  const lon = -15 * (utcH - 12) - (eqt * 180) / Math.PI;
  return { lat: (dec * 180) / Math.PI, lon: ((((lon + 180) % 360) + 360) % 360) - 180 };
}

// ── Normalised events ──
export interface Trade {
  venue: VenueId;
  mkt: Market;
  asset: string;
  ts: number;
  px: number;
  qty: number;
  usd: number;
  side: Side;
}
export interface Liquidation {
  venue: VenueId;
  asset: string;
  ts: number;
  /** The side of the position that was force-closed. */
  pos: 'long' | 'short';
  px: number;
  usd: number;
}
export interface OptionPrint {
  asset: string;
  ts: number;
  instrument: string;
  side: Side;
  /** Underlying notional (contracts × index). */
  usd: number;
  premiumUsd: number;
  iv?: number;
  block: boolean;
}

const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN);
const ok = (t: Trade) => Number.isFinite(t.px) && Number.isFinite(t.qty) && t.px > 0 && t.qty > 0;
const mk = (venue: VenueId, ts: number, px: number, qty: number, side: Side, mkt: Market = 'spot', asset = ''): Trade => ({ venue, mkt, asset, ts, px, qty, usd: px * qty, side });

/** Binance spot aggTrade (combined stream). `m` = buyer is maker ⇒ aggressor sold. */
export function parseBinance(m: unknown, mkt: Market = 'spot'): Trade[] {
  const d = (m as { data?: Record<string, unknown> })?.data;
  if (!d || d.e !== 'aggTrade') return [];
  const t = mk('binance', num(d.T), num(d.p), num(d.q), d.m ? 'sell' : 'buy', mkt, baseOf(String(d.s ?? '')));
  return ok(t) ? [t] : [];
}
/** Coinbase Advanced Trade market_trades: `side` is the maker side ⇒ aggressor is the opposite. Snapshots skipped. */
export function parseCoinbase(m: unknown): Trade[] {
  const x = m as { channel?: string; events?: { type?: string; trades?: Record<string, unknown>[] }[] };
  if (x?.channel !== 'market_trades') return [];
  const out: Trade[] = [];
  for (const e of x.events ?? []) {
    if (e.type !== 'update') continue;
    for (const t of e.trades ?? []) {
      const r = mk('coinbase', Date.parse(String(t.time)), num(t.price), num(t.size), t.side === 'BUY' ? 'sell' : 'buy', 'spot', baseOf(String(t.product_id ?? '')));
      if (ok(r)) out.push(r);
    }
  }
  return out;
}
/** OKX v5 trades: `side` is the taker side. */
export function parseOkx(m: unknown): Trade[] {
  const x = m as { arg?: { channel?: string; instId?: string }; data?: Record<string, unknown>[] };
  if (x?.arg?.channel !== 'trades' || !Array.isArray(x.data)) return [];
  return x.data.map((t) => mk('okx', num(t.ts), num(t.px), num(t.sz), t.side === 'sell' ? 'sell' : 'buy', 'spot', baseOf(String(t.instId ?? (x.arg as { instId?: string })?.instId ?? '')))).filter(ok);
}
/** Bybit v5 publicTrade: `S` is the taker side. */
export function parseBybit(m: unknown, mkt: Market = 'spot'): Trade[] {
  const x = m as { topic?: string; data?: Record<string, unknown>[] };
  if (!x?.topic?.startsWith('publicTrade.') || !Array.isArray(x.data)) return [];
  return x.data.map((t) => mk('bybit', num(t.T), num(t.p), num(t.v), t.S === 'Sell' ? 'sell' : 'buy', mkt, baseOf(String(t.s ?? x.topic!.slice(12))))).filter(ok);
}
/** Kraken v2 trade: `side` is the taker side. Snapshots skipped. */
export function parseKraken(m: unknown): Trade[] {
  const x = m as { channel?: string; type?: string; data?: Record<string, unknown>[] };
  if (x?.channel !== 'trade' || x.type !== 'update' || !Array.isArray(x.data)) return [];
  return x.data.map((t) => mk('kraken', Date.parse(String(t.timestamp)), num(t.price), num(t.qty), t.side === 'sell' ? 'sell' : 'buy', 'spot', baseOf(String(t.symbol ?? '')))).filter(ok);
}
/** Bitstamp live_trades: `type` 0 = buy, 1 = sell (aggressor). */
export function parseBitstamp(m: unknown): Trade[] {
  const x = m as { event?: string; channel?: string; data?: Record<string, unknown> };
  if (x?.event !== 'trade' || !x.data) return [];
  const d = x.data;
  const t = mk('bitstamp', num(d.microtimestamp) / 1000 || num(d.timestamp) * 1000, num(d.price), num(d.amount), num(d.type) === 1 ? 'sell' : 'buy', 'spot', baseOf(String(x.channel ?? '')));
  return ok(t) ? [t] : [];
}
/** Deribit trades: perpetual (BTC/ETH inverse: amount is USD) and options (amount in coins, price in coin). */
export function parseDeribit(m: unknown): { trades: Trade[]; options: OptionPrint[] } {
  const p = (m as { method?: string; params?: { channel?: string; data?: Record<string, unknown>[] } })?.params;
  const out = { trades: [] as Trade[], options: [] as OptionPrint[] };
  if ((m as { method?: string })?.method !== 'subscription' || !p?.channel?.startsWith('trades.') || !Array.isArray(p.data)) return out;
  for (const t of p.data) {
    const name = String(t.instrument_name ?? '');
    const side: Side = t.direction === 'sell' ? 'sell' : 'buy';
    const amount = num(t.amount);
    const px = num(t.price);
    const idx = num(t.index_price);
    if (p.channel.startsWith('trades.option.')) {
      if (!(amount > 0 && idx > 0)) continue;
      out.options.push({ asset: baseOf(name), ts: num(t.timestamp), instrument: name, side, usd: amount * idx, premiumUsd: px * amount * idx, iv: Number.isFinite(num(t.iv)) ? num(t.iv) : undefined, block: !!t.block_trade_id });
    } else if (px > 0 && amount > 0) {
      // Inverse perpetual: amount is USD notional.
      out.trades.push({ venue: 'deribit', mkt: 'perp', asset: baseOf(name), ts: num(t.timestamp), px, qty: amount / px, usd: amount, side });
    }
  }
  return out;
}
/** Binance USD-M forceOrder: order side SELL ⇒ a long was liquidated. */
export function parseBinanceLiq(m: unknown): Liquidation[] {
  const o = (m as { data?: { o?: Record<string, unknown> } })?.data?.o;
  if (!o) return [];
  const px = num(o.ap) || num(o.p);
  const q = num(o.z) || num(o.q);
  if (!(px > 0 && q > 0)) return [];
  return [{ venue: 'binance', asset: baseOf(String(o.s ?? '')), ts: num(o.T), pos: o.S === 'SELL' ? 'long' : 'short', px, usd: px * q }];
}
/** Bybit allLiquidation: `S` Buy ⇒ a long position was liquidated. */
export function parseBybitLiq(m: unknown): Liquidation[] {
  const x = m as { topic?: string; data?: Record<string, unknown>[] };
  if (!x?.topic?.startsWith('allLiquidation.') || !Array.isArray(x.data)) return [];
  return x.data
    .map((t) => ({ venue: 'bybit' as VenueId, asset: baseOf(String(t.s ?? '')), ts: num(t.T), pos: (t.S === 'Buy' ? 'long' : 'short') as 'long' | 'short', px: num(t.p), usd: num(t.p) * num(t.v) }))
    .filter((l) => l.px > 0 && l.usd > 0);
}

// ── Rolling stats ──
const WINDOW_S = 300;
export class VenueStats {
  buy = new Float64Array(WINDOW_S);
  sell = new Float64Array(WINDOW_S);
  count = new Uint32Array(WINDOW_S);
  private sec = 0;
  last = 0;
  lastTs = 0;
  status = 'connecting';
  add(t: Trade, nowS = Math.floor(Date.now() / 1000)): void {
    this.roll(nowS);
    const i = nowS % WINDOW_S;
    (t.side === 'buy' ? this.buy : this.sell)[i] += t.usd;
    this.count[i] += 1;
    this.last = t.px;
    this.lastTs = t.ts;
  }
  roll(nowS: number): void {
    if (!this.sec) this.sec = nowS;
    for (let s = this.sec + 1; s <= nowS && s - this.sec <= WINDOW_S; s++) {
      const i = s % WINDOW_S;
      this.buy[i] = 0;
      this.sell[i] = 0;
      this.count[i] = 0;
    }
    if (nowS > this.sec) this.sec = nowS;
  }
  /** Buy / sell notional over the last `sec` seconds. */
  recent(sec: number, nowS = Math.floor(Date.now() / 1000)): { buy: number; sell: number } {
    this.roll(nowS);
    let buy = 0;
    let sell = 0;
    for (let k = 0; k < Math.min(sec, WINDOW_S); k++) {
      const i = (((nowS - k) % WINDOW_S) + WINDOW_S) % WINDOW_S;
      buy += this.buy[i];
      sell += this.sell[i];
    }
    return { buy, sell };
  }
  totals(nowS = Math.floor(Date.now() / 1000)): { buy: number; sell: number; n: number } {
    this.roll(nowS);
    let buy = 0;
    let sell = 0;
    let n = 0;
    for (let i = 0; i < WINDOW_S; i++) {
      buy += this.buy[i];
      sell += this.sell[i];
      n += this.count[i];
    }
    return { buy, sell, n };
  }
}

/** A large print at one venue followed by a same-direction move at another: the measured follow-through. */
export interface Impulse {
  asset?: string;
  from: VenueId;
  to: VenueId;
  side: Side;
  usd: number;
  lagMs: number;
  bps: number;
  ts: number;
}
export const WHALE_USD: Record<string, number> = { BTC: 250_000, ETH: 150_000, SOL: 50_000, XRP: 50_000, DOGE: 25_000, BNB: 50_000 };
/** Whale threshold for a coin (others: $25K). */
export const whaleUsd = (a: string) => WHALE_USD[a] ?? 25_000;
const FOLLOW_MS = 3000;
const FOLLOW_BPS = 2;

/** Tracks open whale impulses and reports which venues followed and how fast (exported for tests). */
export class ImpulseTracker {
  private open: { from: VenueId; side: Side; usd: number; t0: number; ref: Map<VenueId, number>; done: Set<VenueId> }[] = [];
  onTrade(t: Trade, last: Map<VenueId, number>, whale: number, now = Date.now()): Impulse[] {
    const out: Impulse[] = [];
    this.open = this.open.filter((o) => now - o.t0 <= FOLLOW_MS);
    for (const o of this.open) {
      if (t.venue === o.from || o.done.has(t.venue)) continue;
      const ref = o.ref.get(t.venue);
      if (!ref) continue;
      const bps = ((t.px - ref) / ref) * 1e4 * (o.side === 'buy' ? 1 : -1);
      if (bps >= FOLLOW_BPS) {
        o.done.add(t.venue);
        out.push({ from: o.from, to: t.venue, side: o.side, usd: o.usd, lagMs: now - o.t0, bps, ts: now });
      }
    }
    if (t.usd >= whale) this.open.push({ from: t.venue, side: t.side, usd: t.usd, t0: now, ref: new Map(last), done: new Set() });
    return out;
  }
}

/** Feeds the user can switch on or off (each is one socket). */
export type FeedKey = 'binance' | 'coinbase' | 'okx' | 'bybit' | 'kraken' | 'bitstamp' | 'deribit' | 'binance-perp' | 'bybit-perp';
export const FEEDS: [FeedKey, string][] = [
  ['binance', 'Binance spot'],
  ['coinbase', 'Coinbase spot'],
  ['okx', 'OKX spot'],
  ['bybit', 'Bybit spot'],
  ['kraken', 'Kraken spot'],
  ['bitstamp', 'Bitstamp spot'],
  ['binance-perp', 'Binance perps + liquidations'],
  ['bybit-perp', 'Bybit perps + liquidations'],
  ['deribit', 'Deribit perps + options'],
];

/** Net taker flow between venues: from net sellers to net buyers, matched greedily (exported for tests). */
export function netFlows(net: { id: VenueId; net: number }[], minUsd = 0): { from: VenueId; to: VenueId; usd: number }[] {
  const src = net.filter((v) => v.net < 0).map((v) => ({ id: v.id, left: -v.net })).sort((a, b) => b.left - a.left);
  const dst = net.filter((v) => v.net > 0).map((v) => ({ id: v.id, left: v.net })).sort((a, b) => b.left - a.left);
  const out: { from: VenueId; to: VenueId; usd: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < src.length && j < dst.length) {
    const m = Math.min(src[i].left, dst[j].left);
    if (m >= minUsd && src[i].id !== dst[j].id) out.push({ from: src[i].id, to: dst[j].id, usd: m });
    src[i].left -= m;
    dst[j].left -= m;
    if (src[i].left <= 1e-9) i++;
    if (dst[j].left <= 1e-9) j++;
  }
  return out;
}

export interface FlowEvents {
  trade(t: Trade): void;
  liq(l: Liquidation): void;
  option(o: OptionPrint): void;
  impulse(i: Impulse): void;
}

/** Opens one socket per venue for all chosen coins; stop() closes them all. */
export class FlowHub {
  readonly stats = new Map<VenueId, VenueStats>();
  /** The same rolling window per market type (spot / perps / options notional). */
  readonly markets = new Map<Market, VenueStats>(MARKETS.map(([k]) => [k, new VenueStats()]));
  /** Per coin. */
  readonly byAsset = new Map<string, VenueStats>();
  /** Per venue, market and coin ('binance:perp:BTC'), for filtered net-flow streams. */
  readonly byVenueMarket = new Map<string, VenueStats>();
  /** Last price per coin and venue. */
  readonly lastPx = new Map<string, Map<VenueId, number>>();
  private socks: ReconnectingSocket[] = [];
  private timers: ReturnType<typeof setInterval>[] = [];
  private trackers = new Map<string, ImpulseTracker>();
  readonly assets: string[];
  constructor(
    assets: string | string[],
    private readonly on: FlowEvents,
    private readonly off: ReadonlySet<FeedKey> = new Set(),
  ) {
    this.assets = [...new Set((Array.isArray(assets) ? assets : [assets]).map((a) => a.toUpperCase()).filter((a) => /^[A-Z0-9]{2,12}$/.test(a)))];
    for (const v of VENUES) this.stats.set(v.id, new VenueStats());
    for (const a of this.assets) this.byAsset.set(a, new VenueStats());
  }
  private bump(map: Map<string, VenueStats>, key: string, t: Trade): void {
    let s = map.get(key);
    if (!s) map.set(key, (s = new VenueStats()));
    s.add(t);
  }
  private trade = (t: Trade) => {
    if (!t.asset || !this.byAsset.has(t.asset)) return;
    this.stats.get(t.venue)?.add(t);
    this.markets.get(t.mkt)?.add(t);
    this.byAsset.get(t.asset)!.add(t);
    this.bump(this.byVenueMarket, `${t.venue}:${t.mkt}:${t.asset}`, t);
    let last = this.lastPx.get(t.asset);
    if (!last) this.lastPx.set(t.asset, (last = new Map()));
    let tr = this.trackers.get(t.asset);
    if (!tr) this.trackers.set(t.asset, (tr = new ImpulseTracker()));
    // Spot and perps at one venue share a price map; perps are compared to perps only via their own venue key.
    if (t.mkt === 'spot' || t.venue === 'deribit') {
      for (const i of tr.onTrade(t, last, whaleUsd(t.asset))) this.on.impulse({ ...i, asset: t.asset });
      last.set(t.venue, t.px);
    }
    this.on.trade(t);
  };
  private open(venue: VenueId | 'liq', url: string, onOpen: ((ws: WebSocket) => void) | undefined, onMessage: (m: unknown) => void, ping?: { every: number; frame: string }): void {
    const st = venue === 'liq' ? undefined : this.stats.get(venue);
    const s = new ReconnectingSocket(() => url, {
      onOpen,
      onMessage,
      onStatus: (x) => {
        if (st) st.status = x;
      },
      idleMs: 60_000,
    });
    s.start();
    this.socks.push(s);
    if (ping) this.timers.push(setInterval(() => s.send(ping.frame), ping.every));
  }
  start(): void {
    const A = this.assets;
    if (!A.length) return;
    const low = A.map((a) => a.toLowerCase());
    const each = (f: (m: unknown) => Trade[]) => (m: unknown) => f(m).forEach(this.trade);
    const on = (k: FeedKey) => {
      if (this.off.has(k) && k in VENUE_IDS) this.stats.get(k as VenueId)!.status = 'off';
      return !this.off.has(k);
    };
    if (on('binance')) this.open('binance', `wss://stream.binance.com:9443/stream?streams=${low.map((a) => `${a}usdt@aggTrade`).join('/')}`, undefined, each(parseBinance));
    if (on('coinbase')) this.open('coinbase', 'wss://advanced-trade-ws.coinbase.com', (ws) => A.forEach((a) => ws.send(JSON.stringify({ type: 'subscribe', product_ids: [`${a}-USD`], channel: 'market_trades' }))), each(parseCoinbase));
    if (on('okx')) this.open('okx', 'wss://ws.okx.com:8443/ws/v5/public', (ws) => A.forEach((a) => ws.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'trades', instId: `${a}-USDT` }] }))), each(parseOkx), { every: 25_000, frame: 'ping' });
    if (on('bybit')) this.open('bybit', 'wss://stream.bybit.com/v5/public/spot', (ws) => A.forEach((a) => ws.send(JSON.stringify({ op: 'subscribe', args: [`publicTrade.${a}USDT`] }))), each(parseBybit), { every: 20_000, frame: '{"op":"ping"}' });
    if (on('kraken')) this.open('kraken', 'wss://ws.kraken.com/v2', (ws) => A.forEach((a) => ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'trade', symbol: [`${a}/USD`], snapshot: false } }))), each(parseKraken));
    if (on('bitstamp')) this.open('bitstamp', 'wss://ws.bitstamp.net', (ws) => low.forEach((a) => ws.send(JSON.stringify({ event: 'bts:subscribe', data: { channel: `live_trades_${a}usd` } }))), each(parseBitstamp));
    const der = A.filter((a) => DERIBIT_ASSETS.includes(a));
    if (der.length && on('deribit')) {
      this.open(
        'deribit',
        'wss://www.deribit.com/ws/api/v2',
        (ws) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'public/subscribe', params: { channels: der.flatMap((a) => [`trades.${a}-PERPETUAL.100ms`, `trades.option.${a}.100ms`]) } })),
        (m) => {
          const r = parseDeribit(m);
          r.trades.forEach(this.trade);
          r.options.forEach((o) => {
            if (!this.byAsset.has(o.asset)) return;
            const t: Trade = { venue: 'deribit', mkt: 'options', asset: o.asset, ts: o.ts, px: 1, qty: o.usd, usd: o.usd, side: o.side };
            this.markets.get('options')!.add(t);
            this.bump(this.byVenueMarket, `deribit:options:${o.asset}`, t);
            this.on.option(o);
          });
        },
      );
    } else if (!this.off.has('deribit')) this.stats.get('deribit')!.status = 'n/a';
    // Perpetuals + liquidations (USD-M / linear).
    if (on('binance-perp'))
      this.open('liq', `wss://fstream.binance.com/market/stream?streams=${low.flatMap((a) => [`${a}usdt@forceOrder`, `${a}usdt@aggTrade`]).join('/')}`, undefined, (m) => {
        parseBinanceLiq(m).forEach((l) => this.byAsset.has(l.asset) && this.on.liq(l));
        parseBinance(m, 'perp').forEach(this.trade);
      });
    if (on('bybit-perp'))
      this.open(
        'liq',
        'wss://stream.bybit.com/v5/public/linear',
        (ws) => A.forEach((a) => ws.send(JSON.stringify({ op: 'subscribe', args: [`allLiquidation.${a}USDT`, `publicTrade.${a}USDT`] }))),
        (m) => {
          parseBybitLiq(m).forEach((l) => this.byAsset.has(l.asset) && this.on.liq(l));
          parseBybit(m, 'perp').forEach(this.trade);
        },
        { every: 20_000, frame: '{"op":"ping"}' },
      );
  }
  stop(): void {
    for (const t of this.timers) clearInterval(t);
    for (const s of this.socks) s.stop();
    this.timers = [];
    this.socks = [];
  }
  /** Coinbase vs Binance spot price gap in bps for a coin — a widely used read on US institutional demand. */
  coinbasePremiumBps(asset = this.assets[0]): number | undefined {
    const m = this.lastPx.get(asset);
    const cb = m?.get('coinbase');
    const bn = m?.get('binance');
    return cb && bn ? ((cb - bn) / bn) * 1e4 : undefined;
  }
}

// ── On-chain: large Bitcoin transfers as they enter the mempool ──
/** A large unconfirmed BTC transaction (blockchain.info public websocket, no key). */
export interface ChainTx {
  hash: string;
  ts: number;
  btc: number;
  /** Largest output: its address and amount (the likely recipient; change detection is not possible here). */
  topAddr: string;
  topBtc: number;
  inputs: number;
  outputs: number;
}
/** Parses blockchain.info `utx` messages (exported for tests). Values are in satoshis. */
export function parseUtx(m: unknown): ChainTx | undefined {
  const x = (m as { op?: string; x?: { hash?: string; time?: number; inputs?: { prev_out?: { value?: number } }[]; out?: { addr?: string; value?: number }[] } })?.x;
  if ((m as { op?: string })?.op !== 'utx' || !x?.hash || !Array.isArray(x.out)) return undefined;
  let total = 0;
  let top = { addr: '', value: 0 };
  for (const o of x.out) {
    const v = Number(o.value) || 0;
    total += v;
    if (v > top.value) top = { addr: String(o.addr ?? ''), value: v };
  }
  return { hash: x.hash, ts: (Number(x.time) || 0) * 1000 || Date.now(), btc: total / 1e8, topAddr: top.addr, topBtc: top.value / 1e8, inputs: x.inputs?.length ?? 0, outputs: x.out.length };
}

/** Streams unconfirmed BTC transactions and reports those moving at least `minBtc`; tracks the BTC/USD price. */
export class ChainWatch {
  btcUsd = 0;
  status = 'connecting';
  private sock?: ReconnectingSocket;
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private readonly onTx: (t: ChainTx) => void,
    public minBtc = 25,
  ) {}
  start(): void {
    const price = () =>
      fetch('https://mempool.space/api/v1/prices')
        .then((r) => r.json())
        .then((j: { USD?: number }) => {
          if (j.USD) this.btcUsd = j.USD;
        })
        .catch(() => undefined);
    void price();
    this.timer = setInterval(price, 60_000);
    this.sock = new ReconnectingSocket(() => 'wss://ws.blockchain.info/inv', {
      onOpen: (ws) => ws.send(JSON.stringify({ op: 'unconfirmed_sub' })),
      onMessage: (m) => {
        const t = parseUtx(m);
        if (t && t.btc >= this.minBtc) this.onTx(t);
      },
      onStatus: (s) => (this.status = s),
      idleMs: 60_000,
    });
    this.sock.start();
  }
  stop(): void {
    clearInterval(this.timer);
    this.sock?.stop();
  }
}
