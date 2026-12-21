import { Trade } from '../../core/types';
import { BridgeCandle } from '../bridgeProtocol';
import { QuoteSideInference, VendorChannel, VendorConn, VendorFeed, VendorTransport } from './common';
import { rootOfVendorSymbol, rootSpecs } from './vendorSymbols';

/**
 * London Strategic Edge (londonstrategicedge.com) — market data with the user's own LSE API key: forex, US / UK /
 * EU / Canadian stocks, crypto, futures (CME), indices and commodities.
 *
 * Interface (from LSE's own client, github.com/londonstrategicedge/lse-data, v3):
 *   REST   https://download.londonstrategicedge.com/v3/…  with header `X-API-Key` (added by the main process /
 *          web server, electron/vendorNet.cjs — the key never reaches this page). LSE refuses browser calls from other
 *          sites (CORS), so every call goes through the main process anyway.
 *            /v3/pairs?market=&q=&limit=   instrument lookup (symbol, name, pair_id …)
 *            /v3/export?market=&symbol=&timeframe=1m&from=&to=&format=csv&data=candles   candle CSV
 *              columns time,open,high,low,close,volume,trades — time "YYYY-MM-DD HH:MM:SS" UTC (candle open)
 *            /v3/markets   what the key may open (Test button)
 *   Live   wss://data-ws.londonstrategicedge.com (channel 'ws': forex, stocks, futures, indices, commodities) and
 *          wss://london-ws.londonstrategicedge.com (channel 'stream': crypto and .L / .EU shares, since Nov 2026).
 *          The main process sends {"action":"auth","api_key":…} on open; this page then sends only
 *          {"action":"subscribe"|"unsubscribe"|"ping","symbol"?} frames. Server frames by "type": welcome,
 *          authenticated, tick {symbol, price, bid, ask, volume, ts (ISO-8601)}, error {code, message}, pong, subscribed.
 *          Ping every 25 s. Fatal (no retry): INVALID_KEY, MISSING_KEY, QUOTA_EXCEEDED.
 *
 * Gold / silver naming and the exact spelling the socket accepts are not documented, so the instrument is looked up
 * through /v3/pairs on connect, subscribed by its display name (EUR/USD, BTC/USD — as LSE's examples stream), and a
 * tick is accepted under either spelling. LSE publishes no aggressor side and no depth: the side is the quote rule
 * (bid / ask on the tick) or the tick rule.
 *
 * Terms: LSE data is for your own research and trading; it may not be redistributed or resold (londonstrategicedge.com/terms).
 */

export const LSE_SETUP =
  'London Strategic Edge: create an account at londonstrategicedge.com, copy your API key into Tools → Connections → London Strategic Edge and Save, then Test. ' +
  'Symbols: EUR_USD (forex), AAPL (US stocks), VOD.L / ASML.EU (London / Europe), BTCUSDT (crypto), ESZ6 (CME futures); ' +
  'type market:SYMBOL to force a market (commodities:XAU_USD). Live = trade / quote ticks (no depth, side by quote rule); history = 1-minute candles. ' +
  'Free plan: 60 calls a minute and 12.5 M rows a day. The data is for your own use only — LSE forbids redistributing it.';

export const LSE_REST_HOST = 'download.londonstrategicedge.com';
export const LSE_MARKETS = ['us_stocks', 'uk_stocks', 'ca_stocks', 'eu_stocks', 'forex', 'crypto', 'futures', 'indices', 'commodities', 'cme', 'nasdaq'] as const;
export type LseMarket = (typeof LSE_MARKETS)[number];

const CCY = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'NZD', 'CAD', 'SEK', 'NOK', 'DKK', 'PLN', 'HUF', 'CZK', 'TRY', 'ZAR', 'MXN', 'SGD', 'HKD', 'CNH', 'ILS']);
const METALS = new Set(['XAU', 'XAG', 'XPT', 'XPD']);
const CRYPTO = new Set(['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'BNB', 'LTC', 'AVAX', 'LINK', 'DOT', 'TRX', 'TON', 'SHIB', 'PEPE', 'SUI', 'BCH']);
const INDEX_NAMES = new Set(['SPX', 'NDX', 'DJI', 'RUT', 'VIX', 'US500', 'US100', 'US30', 'UK100', 'GER40', 'DE40', 'FTSE', 'DAX', 'NI225', 'JP225']);

/** Uppercase letters and digits only, USDT/USDC read as USD (BTC/USD ≡ BTCUSDT ≡ btc-usd). */
export function lseKey(s: string): string {
  return String(s)
    .toUpperCase()
    .replace(/[^A-Z0-9.]/g, '')
    .replace(/\.(?!L$|EU$)/g, '')
    .replace(/USD[TC]$/, 'USD');
}

export interface LseGuess {
  /** Markets to look the instrument up in, most likely first. */
  markets: LseMarket[];
  /** Query for /v3/pairs and the fallback symbol. */
  symbol: string;
  /** Crypto and .L / .EU shares stream from the London socket. */
  socket: 'main' | 'london';
}

/** What the user typed → candidate LSE markets, the lookup symbol and the socket. */
export function lseGuess(input: string): LseGuess {
  const raw = input.trim();
  const forced = /^([a-z_]+):(.+)$/i.exec(raw);
  if (forced && (LSE_MARKETS as readonly string[]).includes(forced[1].toLowerCase())) {
    const m = forced[1].toLowerCase() as LseMarket;
    const sym = forced[2].trim().toUpperCase();
    return { markets: [m], symbol: sym, socket: m === 'crypto' || m === 'uk_stocks' || m === 'eu_stocks' ? 'london' : 'main' };
  }
  const s = raw.toUpperCase().replace(/\s+/g, '');
  if (/\.L$/.test(s)) return { markets: ['uk_stocks'], symbol: s, socket: 'london' };
  if (/\.EU$/.test(s)) return { markets: ['eu_stocks'], symbol: s, socket: 'london' };
  const pair = /^([A-Z]{3,5})[_/\-]?([A-Z]{3,4})$/.exec(s);
  if (pair) {
    const [, a, b] = pair;
    if (CRYPTO.has(a) && /^(USD|USDT|USDC|EUR|BTC)$/.test(b)) return { markets: ['crypto'], symbol: `${a}${b === 'USD' ? 'USDT' : b}`, socket: 'london' };
    if (METALS.has(a) && CCY.has(b)) return { markets: ['forex', 'commodities'], symbol: `${a}_${b}`, socket: 'main' };
    if (CCY.has(a) && CCY.has(b)) return { markets: ['forex'], symbol: `${a}_${b}`, socket: 'main' };
  }
  if (/^[A-Z0-9]{2,10}USD[TC]$/.test(s)) return { markets: ['crypto'], symbol: s, socket: 'london' };
  if (/^(GOLD|SILVER)$/.test(s)) return { markets: ['commodities', 'forex'], symbol: s === 'GOLD' ? 'XAU_USD' : 'XAG_USD', socket: 'main' };
  if (INDEX_NAMES.has(s)) return { markets: ['indices'], symbol: s, socket: 'main' };
  // CME contract: root + month code + 1–2 year digits (ESZ6, NQH27, MESZ6).
  if (/^[A-Z0-9]{1,4}[FGHJKMNQUVXZ]\d{1,2}$/.test(s) && rootOfVendorSymbol(s)) return { markets: ['futures', 'cme'], symbol: s, socket: 'main' };
  return { markets: ['us_stocks'], symbol: s, socket: 'main' };
}

export interface LsePair {
  symbol: string;
  name?: string;
  market?: string;
}

/** /v3/pairs answer → instruments (accepts a bare list or {pairs|data|items|results|rows: […]}). */
export function parseLsePairs(body: string): LsePair[] {
  let j: unknown;
  try {
    j = JSON.parse(body);
  } catch {
    return [];
  }
  const o = j as Record<string, unknown>;
  const list = Array.isArray(j) ? j : ['pairs', 'data', 'items', 'results', 'rows'].map((k) => o?.[k]).find(Array.isArray);
  if (!Array.isArray(list)) return [];
  const out: LsePair[] = [];
  for (const r of list) {
    if (typeof r === 'string') out.push({ symbol: r });
    else if (r && typeof r === 'object') {
      const x = r as Record<string, unknown>;
      const sym = x.symbol ?? x.ticker ?? x.pair;
      if (typeof sym === 'string' && sym) out.push({ symbol: sym, name: typeof x.name === 'string' ? x.name : undefined, market: typeof x.market === 'string' ? x.market : undefined });
    }
  }
  return out;
}

/** The lookup hit that is the typed instrument (same letters, symbol or name), else undefined. */
export function pickLsePair(input: string, list: LsePair[]): LsePair | undefined {
  const k = lseKey(input);
  return list.find((p) => lseKey(p.symbol) === k) ?? list.find((p) => p.name && lseKey(p.name) === k);
}

const qs = (o: Record<string, string | number>) =>
  Object.entries(o)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');

export function lsePairsPath(market: string, q: string, limit = 10): string {
  return `/v3/pairs?${qs({ market, q, limit })}`;
}

/** "YYYY-MM-DD HH:MM:SS" UTC. */
export function lseTime(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

export function lseExportPath(o: { market: string; symbol: string; timeframe?: string; fromMs: number; toMs: number }): string {
  return `/v3/export?${qs({ market: o.market, symbol: o.symbol, timeframe: o.timeframe ?? '1m', from: lseTime(o.fromMs), to: lseTime(o.toMs), format: 'csv', adjusted: 1, data: 'candles' })}`;
}

/** UTC "YYYY-MM-DD HH:MM:SS" / ISO-8601 / epoch s or ms → epoch ms (NaN if unreadable). */
export function lseParseTime(v: unknown): number {
  if (typeof v === 'number') return v > 1e11 ? v : v * 1000;
  if (typeof v !== 'string' || !v) return NaN;
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return lseParseTime(Number(s));
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s.replace(' ', 'T') : `${s.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

/** Candle CSV (/v3/export format=csv) → candles stamped at their open, oldest first. */
export function parseLseCsv(body: string): BridgeCandle[] {
  const lines = body.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const head = lines[0].split(',').map((h) => h.trim().replace(/^"|"$/g, '').toLowerCase());
  const col = (n: string) => head.indexOf(n);
  const ti = col('time') >= 0 ? col('time') : col('date');
  const [oi, hi, li, ci, vi] = ['open', 'high', 'low', 'close', 'volume'].map(col);
  if (ti < 0 || oi < 0 || hi < 0 || li < 0 || ci < 0) return [];
  const out: BridgeCandle[] = [];
  for (let k = 1; k < lines.length; k++) {
    const f = lines[k].split(',').map((x) => x.trim().replace(/^"|"$/g, ''));
    const t = lseParseTime(f[ti]);
    const o = Number(f[oi]);
    const h = Number(f[hi]);
    const l = Number(f[li]);
    const c = Number(f[ci]);
    const v = vi >= 0 ? Number(f[vi]) : 0;
    if (!Number.isFinite(t) || ![o, h, l, c].every((x) => Number.isFinite(x) && x > 0)) continue;
    out.push({ t, o, h, l, c, v: Number.isFinite(v) && v > 0 ? v : 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

export interface LseTick {
  symbol: string;
  price: number;
  bid?: number;
  ask?: number;
  volume?: number;
  ts: number;
}

const pos = (v: unknown) => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined;
};

/** A "tick" frame → tick (price falls back to the bid / ask mid when only a quote is sent). */
export function parseLseTick(m: Record<string, unknown>, now = Date.now()): LseTick | undefined {
  const bid = pos(m.bid);
  const ask = pos(m.ask);
  const price = pos(m.price) ?? (bid && ask ? (bid + ask) / 2 : undefined);
  if (!price || typeof m.symbol !== 'string') return undefined;
  const ts = lseParseTime(m.ts ?? m.timestamp ?? m.time);
  return { symbol: m.symbol, price, bid, ask, volume: pos(m.volume), ts: Number.isFinite(ts) ? ts : now };
}

/** Errors that a reconnect cannot fix (LSE's own client stops on these too). */
export const LSE_FATAL = new Set(['INVALID_KEY', 'MISSING_KEY', 'QUOTA_EXCEEDED', 'REPLAY_REMOVED', 'ACCOUNT_REQUIRED', 'PLAN_ENDED']);

/** Picker presets. */
export const LSE_PRESETS: Array<{ symbol: string; name: string }> = [
  { symbol: 'EUR_USD', name: 'EUR/USD · forex' },
  { symbol: 'GBP_USD', name: 'GBP/USD · forex' },
  { symbol: 'USD_JPY', name: 'USD/JPY · forex' },
  { symbol: 'XAU_USD', name: 'Gold · looked up in forex, then commodities' },
  { symbol: 'XAG_USD', name: 'Silver · looked up in forex, then commodities' },
  { symbol: 'BTCUSDT', name: 'BTC/USD · crypto' },
  { symbol: 'ETHUSDT', name: 'ETH/USD · crypto' },
  { symbol: 'AAPL', name: 'Apple · US stocks' },
  { symbol: 'NVDA', name: 'NVIDIA · US stocks' },
  { symbol: 'SPY', name: 'SPDR S&P 500 ETF · US stocks' },
  { symbol: 'QQQ', name: 'Invesco QQQ · US stocks' },
  { symbol: 'VOD.L', name: 'Vodafone · London' },
  { symbol: 'ASML.EU', name: 'ASML · Europe' },
  { symbol: 'ESZ6', name: 'E-mini S&P Dec 2026 · CME futures' },
];

/** Footprint row size from the instrument's usual tick. */
export function lseRowSize(symbol: string): number {
  const g = lseGuess(symbol);
  const s = g.symbol;
  if (g.markets[0] === 'futures') return rootSpecs(rootOfVendorSymbol(s)).tickSize ?? 0.25;
  if (/^XAU/.test(s)) return 0.1;
  if (/^XAG/.test(s)) return 0.01;
  if (/^XP[TD]/.test(s)) return 0.1;
  if (g.markets[0] === 'forex') return /JPY/.test(s) ? 0.01 : 0.0001;
  if (g.markets[0] === 'crypto') return /^BTC/.test(s) ? 1 : /^ETH/.test(s) ? 0.1 : 0.0001;
  return 0.01;
}

/** Historical backfill: 1-minute candles over this many days (the key's plan counts rows). */
export const LSE_HISTORY = { days: 5, maxDays: 30 };

export class LseFeed extends VendorFeed {
  private conn?: VendorConn;
  private ping?: ReturnType<typeof setInterval>;
  private readonly sides = new QuoteSideInference();
  private keys = new Set<string>();
  private resolved?: { market: string; symbol: string; stream: string; channel: VendorChannel };
  private authed = false;
  private historyStarted = false;

  constructor(
    symbol: string,
    rowSizeHint: number,
    transport: VendorTransport | undefined,
    private readonly opts: { now?: () => number; pingMs?: number } = {},
  ) {
    super('London Strategic Edge', 'lse', symbol, rowSizeHint, transport);
  }

  protected setupHint(): string {
    return 'Tools → Connections → London Strategic Edge: your LSE API key.';
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** /v3/pairs lookup in the guessed markets; falls back to the guessed symbol in the first market. */
  private async resolve(): Promise<{ market: string; symbol: string; stream: string; channel: VendorChannel }> {
    const g = lseGuess(this.symbol);
    const channel: VendorChannel = g.socket === 'london' ? 'stream' : 'ws';
    const q = g.symbol.replace(/USD[TC]$/, '').replace(/_.*$/, '').replace(/\.(L|EU)$/, '');
    for (const m of g.markets) {
      const r = await this.transport!.request('lse', lsePairsPath(m, q, 25));
      if (r.status === 401 || r.status === 403) throw new LseRefusal(r.status, r.body);
      if (r.status !== 200) continue;
      const list = parseLsePairs(r.body);
      const hit = pickLsePair(g.symbol, list) ?? pickLsePair(this.symbol, list);
      if (hit) return { market: hit.market && (LSE_MARKETS as readonly string[]).includes(hit.market) ? hit.market : m, symbol: hit.symbol, stream: hit.name && hit.name.includes('/') ? hit.name : hit.symbol, channel };
    }
    const m0 = g.markets[0];
    const stream = m0 === 'forex' ? g.symbol.replace('_', '/') : m0 === 'crypto' ? g.symbol.replace(/USD[TC]$/, '/USD') : g.symbol;
    return { market: m0, symbol: g.symbol, stream, channel };
  }

  protected connect(gen: number): void {
    const t = this.transport!;
    this.authed = false;
    this.historyStarted = false;
    this.sides.reset();
    void (t.settings ? t.settings('lse') : Promise.resolve({} as Record<string, string | number | boolean | undefined>))
      .then(async (cfg) => {
        if (gen !== this.gen) return;
        if (cfg.hasApiKey === false) return this.fatal(gen, 'London Strategic Edge API key not set — Tools → Connections → London Strategic Edge.');
        let r: { market: string; symbol: string; stream: string; channel: VendorChannel };
        try {
          r = await this.resolve();
        } catch (e) {
          if (e instanceof LseRefusal) return this.fatal(gen, e.message);
          throw e;
        }
        if (gen !== this.gen) return;
        this.resolved = r;
        this.keys = new Set([lseKey(r.symbol), lseKey(r.stream), lseKey(this.symbol)]);
        this.conn = t.open('lse', r.channel, {
          onState: (s, detail) => {
            if (gen !== this.gen) return;
            if (s !== 'open') this.fail(gen, detail ?? (s === 'closed' ? 'London Strategic Edge connection closed' : 'London Strategic Edge connection error'));
          },
          onData: (d) => {
            if (gen !== this.gen || typeof d !== 'string') return;
            for (const line of d.split('\n')) if (line.trim()) this.onFrame(gen, line, cfg);
          },
        });
      })
      .catch((e) => this.fail(gen, String((e as Error)?.message ?? e)));
  }

  private onFrame(gen: number, text: string, cfg: Record<string, string | number | boolean | undefined>): void {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const r = this.resolved!;
    switch (m.type) {
      case 'authenticated': {
        this.authed = true;
        this.conn?.write(JSON.stringify({ action: 'subscribe', symbol: r.stream }));
        clearInterval(this.ping);
        this.ping = setInterval(() => this.conn?.write(JSON.stringify({ action: 'ping' })), this.opts.pingMs ?? 25_000);
        const tier = typeof m.tier === 'string' ? ` · ${m.tier}` : '';
        this.hello(gen, { exchange: `London Strategic Edge · ${r.market} · ${r.symbol}${tier}`, tickSize: this.rowSizeHint || lseRowSize(this.symbol) });
        this.loadHistory(gen, r, cfg);
        return;
      }
      case 'tick': {
        const k = parseLseTick(m, this.now());
        if (!k || !this.keys.has(lseKey(k.symbol))) return;
        this.sides.quote(k.bid, k.ask);
        const trade: Trade = { ts: k.ts, price: k.price, size: k.volume ?? 1, side: this.sides.side(k.price) };
        this.trade(gen, trade);
        return;
      }
      case 'error': {
        const code = String(m.code ?? '').toUpperCase();
        const msg = `London Strategic Edge: ${String(m.message ?? (code || 'error'))}${code ? ` (${code})` : ''}`;
        // Before the login (bad key) or a plan / quota stop: retrying cannot help.
        if (!this.authed || LSE_FATAL.has(code)) return this.fatal(gen, msg);
        this.emitStatus('live', msg);
        return;
      }
      default:
        return; // welcome, pong, subscribed …
    }
  }

  /** 1-minute candles for the last `histDays` days through the main process, then history-end. */
  private loadHistory(gen: number, r: { market: string; symbol: string }, cfg: Record<string, string | number | boolean | undefined>): void {
    if (this.historyStarted) return;
    this.historyStarted = true;
    const days = Math.max(0, Math.min(LSE_HISTORY.maxDays, typeof cfg.histDays === 'number' ? cfg.histDays : LSE_HISTORY.days));
    if (!days) return this.history(gen, [], 60_000, 'open', []);
    const to = Math.floor(this.now() / 60_000) * 60_000;
    void this.transport!.request('lse', lseExportPath({ market: r.market, symbol: r.symbol, fromMs: to - days * 86_400_000, toMs: to })).then(
      (res) => {
        if (gen !== this.gen) return;
        const candles = res.status === 200 ? parseLseCsv(res.body) : [];
        this.history(gen, candles, 60_000, 'open', []);
        if (res.status !== 200) this.emitStatus('live', `${this.name} · ${this.symbol} — no history: ${lseHttpText(res.status, res.body)}`);
      },
      (e) => {
        if (gen !== this.gen) return;
        this.history(gen, [], 60_000, 'open', []);
        this.emitStatus('live', `${this.name} · ${this.symbol} — no history: ${String((e as Error)?.message ?? e)}`);
      },
    );
  }

  protected disconnect(): void {
    clearInterval(this.ping);
    this.ping = undefined;
    this.conn?.close();
    this.conn = undefined;
  }
}

class LseRefusal extends Error {
  constructor(status: number, body: string) {
    super(`London Strategic Edge: ${lseHttpText(status, body)}`);
  }
}

/** HTTP status + LSE's refusal body {code, message} → one line. */
export function lseHttpText(status: number, body: string): string {
  let msg = '';
  try {
    const j = JSON.parse(body) as { code?: string; message?: string };
    msg = [j.message, j.code && `(${j.code})`].filter(Boolean).join(' ');
  } catch {
    msg = body.slice(0, 160);
  }
  if (status === 401) return `API key rejected${msg ? ` — ${msg}` : ''}`;
  if (status === 403) return `your plan does not include this${msg ? ` — ${msg}` : ''}`;
  if (status === 429) return `rate limit reached${msg ? ` — ${msg}` : ''}`;
  if (status === 0) return msg || 'request failed';
  return `HTTP ${status}${msg ? ` ${msg}` : ''}`;
}

/** Tools → Connections → London Strategic Edge → Test: /v3/markets (what this key may open). */
export async function testLse(transport: VendorTransport): Promise<string> {
  try {
    const r = await transport.request('lse', '/v3/markets');
    if (r.status !== 200) return lseHttpText(r.status, r.body);
    let names: string[] = [];
    try {
      const j = JSON.parse(r.body) as unknown;
      const list = Array.isArray(j) ? j : ((j as Record<string, unknown>)?.markets as unknown[]);
      if (Array.isArray(list)) names = list.map((x) => (typeof x === 'string' ? x : String((x as Record<string, unknown>)?.market ?? (x as Record<string, unknown>)?.name ?? ''))).filter(Boolean);
    } catch {
      /* not JSON */
    }
    return `OK — London Strategic Edge accepted the key${names.length ? ` (markets: ${names.slice(0, 12).join(', ')})` : ''}.`;
  } catch (e) {
    return `request failed: ${String((e as Error)?.message ?? e)}`;
  }
}
