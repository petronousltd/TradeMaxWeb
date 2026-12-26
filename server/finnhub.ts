/**
 * Finnhub for every user without handing out the admin's key: pages connect here (same origin), the server adds the
 * key. Finnhub allows one live connection per key, so all pages share one upstream socket and each page only gets the
 * symbols it subscribed to. Candles: GET /xrest/finnhub/api/v1/(stock|forex)/candle, the key added the same way.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { proxiedHeaders } from './proxy';

export const FINNHUB_WS_PATH = '/xws/finnhub';
const HTTP_PREFIX = '/xrest/finnhub';
const SYMBOL = /^[A-Za-z0-9:_.\-/ ]{1,48}$/;
/** Symbols one user may follow at once, and their open sockets: the key's own limits are shared by everyone. */
const MAX_SYMBOLS = 20;
const MAX_SOCKETS = 12;
const ALLOWED_CHECK_MS = 15_000;
const LINGER_MS = 10_000;

interface Client {
  ws: WebSocket;
  owner: string;
  symbols: Set<string>;
}
interface Hub {
  up: WebSocket;
  ready: Promise<boolean>;
  clients: Set<Client>;
  linger?: ReturnType<typeof setTimeout>;
}

/** The candle request to send on (with the key), null = refuse, undefined = not this route. */
export function finnhubCandleUrl(url: string, key: string): string | null | undefined {
  const u = new URL(url, 'http://x');
  if (u.pathname !== HTTP_PREFIX && !u.pathname.startsWith(`${HTTP_PREFIX}/`)) return undefined;
  const m = /^\/xrest\/finnhub(\/api\/v1\/(?:stock|forex)\/candle)$/.exec(u.pathname);
  if (!m) return null;
  const q = new URLSearchParams();
  for (const k of ['symbol', 'resolution', 'from', 'to']) q.set(k, (u.searchParams.get(k) ?? '').slice(0, 64));
  q.set('token', key);
  return `https://finnhub.io${m[1]}?${q}`;
}

export class FinnhubRelay {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  private readonly hubs = new Map<string, Hub>();

  constructor(private readonly o: { connect?: (key: string) => WebSocket; fetchFn?: typeof fetch } = {}) {}

  private hub(key: string): Hub {
    const had = this.hubs.get(key);
    if (had) return had;
    const up = this.o.connect?.(key) ?? new WebSocket(`wss://ws.finnhub.io?token=${encodeURIComponent(key)}`, { handshakeTimeout: 15_000 });
    const h: Hub = {
      up,
      clients: new Set(),
      ready: new Promise((resolve) => {
        up.on('open', () => resolve(true));
        up.on('close', () => resolve(false));
        up.on('error', () => resolve(false));
      }),
    };
    this.hubs.set(key, h);
    const end = () => {
      clearTimeout(h.linger);
      if (this.hubs.get(key) === h) this.hubs.delete(key);
      for (const c of [...h.clients]) c.ws.close();
      h.clients.clear();
    };
    up.on('close', end);
    up.on('error', () => (end(), up.terminate()));
    up.on('message', (d) => this.fanOut(h, d.toString()));
    return h;
  }

  private fanOut(h: Hub, text: string): void {
    let m: { type?: unknown; data?: Array<{ s?: unknown }> };
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    for (const c of h.clients) {
      if (c.ws.readyState !== WebSocket.OPEN) continue;
      if (m.type === 'trade' && Array.isArray(m.data)) {
        const data = m.data.filter((x) => c.symbols.has(String(x?.s)));
        if (data.length) c.ws.send(JSON.stringify({ type: 'trade', data }));
      } else if (m.type === 'ping' || m.type === 'error') c.ws.send(text);
    }
  }

  private follow(h: Hub, c: Client, symbol: string, on: boolean): void {
    if (on === c.symbols.has(symbol)) return;
    const others = [...h.clients].some((x) => x !== c && x.symbols.has(symbol));
    if (on) c.symbols.add(symbol);
    else c.symbols.delete(symbol);
    if (!others && h.up.readyState === WebSocket.OPEN) h.up.send(JSON.stringify({ type: on ? 'subscribe' : 'unsubscribe', symbol }));
  }

  private of(h: Hub, owner: string): Client[] {
    return [...h.clients].filter((c) => c.owner === owner);
  }

  /** A page's socket. `allowed` is asked again while it is open (signed out, right taken away). */
  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, key: string | undefined, owner: string, allowed: () => boolean): Promise<void> {
    socket.on('error', () => undefined);
    if (!allowed()) return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    if (!key) return void socket.end('HTTP/1.1 409 Conflict\r\n\r\n'); // the admin has not saved a Finnhub key
    const h = this.hub(key);
    if (this.of(h, owner).length >= MAX_SOCKETS) return void socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    clearTimeout(h.linger);
    // Answered only once Finnhub accepted the key: a refused key fails the page's handshake as it would directly.
    if (!(await h.ready) || h.up.readyState !== WebSocket.OPEN) return void socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    if (socket.destroyed) return this.lingerIfEmpty(h);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const c: Client = { ws, owner, symbols: new Set() };
      clearTimeout(h.linger);
      h.clients.add(c);
      const check = setInterval(() => !allowed() && ws.close(), ALLOWED_CHECK_MS);
      check.unref();
      ws.on('message', (d) => {
        try {
          const m = JSON.parse(d.toString()) as { type?: unknown; symbol?: unknown };
          const s = String(m.symbol ?? '');
          if (!SYMBOL.test(s)) return;
          if (m.type === 'subscribe') {
            if (new Set([...this.of(h, owner).flatMap((x) => [...x.symbols]), s]).size > MAX_SYMBOLS) ws.send(JSON.stringify({ type: 'error', msg: `at most ${MAX_SYMBOLS} symbols at once` }));
            else this.follow(h, c, s, true);
          }
          else if (m.type === 'unsubscribe') this.follow(h, c, s, false);
        } catch {
          /* not a Finnhub request */
        }
      });
      const gone = () => {
        clearInterval(check);
        if (!h.clients.has(c)) return;
        for (const s of [...c.symbols]) this.follow(h, c, s, false);
        h.clients.delete(c);
        this.lingerIfEmpty(h);
      };
      ws.on('close', gone);
      ws.on('error', gone);
    });
  }

  /** The last page left: keep the socket a moment (a chart changing symbol reconnects at once). */
  private lingerIfEmpty(h: Hub): void {
    if (h.clients.size) return;
    clearTimeout(h.linger);
    h.linger = setTimeout(() => !h.clients.size && h.up.close(), LINGER_MS);
    h.linger.unref();
  }

  /** Answers a candle request; false = another route. */
  async http(req: IncomingMessage, res: ServerResponse, key: string | undefined, allowed: boolean): Promise<boolean> {
    const target = finnhubCandleUrl(req.url ?? '/', key ?? '');
    if (target === undefined) return false;
    const fail = (status: number, msg: string) => (res.writeHead(status, { 'Content-Type': 'text/plain' }).end(msg), true);
    if (req.method !== 'GET') return fail(405, 'GET only');
    if (target === null) return fail(404, 'not found');
    if (!allowed) return fail(403, 'Your account does not include keyed data feeds.');
    if (!key) return fail(409, 'The admin has not saved a Finnhub key.');
    try {
      const r = await (this.o.fetchFn ?? fetch)(target, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
      const body = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, proxiedHeaders(r.headers.get('content-type'))).end(body);
    } catch {
      return fail(502, 'Finnhub is not reachable'); // never the error text: it can hold the address with the key
    }
    return true;
  }

  stop(): void {
    for (const h of this.hubs.values()) h.up.close();
  }
}
