/**
 * The same-origin proxies the browser build needs for providers that send no CORS headers — the routes vite.config.ts
 * gives `npm run dev`: the ForexFactory calendar, public exchange REST (/xrest/<alias>/…) and Weltrade's tick socket,
 * which only accepts its own Origin. GET only, fixed upstream hosts, no cookies forwarded.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { SECURITY_HEADERS } from './http';

export const XREST_HOSTS: Record<string, string> = {
  bitfinex: 'api-pub.bitfinex.com',
  bitmex: 'www.bitmex.com',
  phemex: 'api.phemex.com',
  whitebit: 'whitebit.com',
  krakenfut: 'futures.kraken.com',
  weltrade: 'weltradecharts.com',
  vest: 'api-gateway.hz.vestmarkets.com',
  cftc: 'www.cftc.gov',
  yahoo: 'query1.finance.yahoo.com',
  clanker: 'www.clanker.world',
  htx: 'api.huobi.pro',
};

/** Upstream URL for a proxied path, or undefined (exported for tests). */
export function upstreamFor(url: string): string | undefined {
  const u = new URL(url, 'http://x');
  if (u.pathname.startsWith('/ffcal/')) return `https://nfs.faireconomy.media${u.pathname.slice(6)}${u.search}`;
  const m = /^\/xrest\/([a-z]+)(\/.*)$/.exec(u.pathname);
  if (m && XREST_HOSTS[m[1]]) return `https://${XREST_HOSTS[m[1]]}${m[2]}${u.search}`;
  return undefined;
}

const MAX_BYTES = 16 * 1024 * 1024;

/**
 * Headers for a proxied third-party body served from the TradeMax origin: never rendered as a page (sandboxed, no
 * subresources, no framing, no sniffing); HTML (or anything that sniffs as markup) goes out as text/plain.
 */
export function proxiedHeaders(upstreamType: string | null): Record<string, string> {
  const t = upstreamType ?? 'application/octet-stream';
  const markup = /^\s*(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml)\b/i.test(t) || !/^[\w.+-]+\/[\w.+-]+/.test(t);
  return {
    ...SECURITY_HEADERS,
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': markup ? 'text/plain; charset=utf-8' : t,
    'Cache-Control': 'no-store',
  };
}

export async function proxyHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const target = upstreamFor(req.url ?? '/');
  if (!target) return false;
  if (req.method !== 'GET') {
    res.writeHead(405).end();
    return true;
  }
  try {
    const r = await fetch(target, { headers: { Accept: String(req.headers.accept ?? '*/*'), 'User-Agent': 'TradeMax' }, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    const body = Buffer.from(await r.arrayBuffer());
    if (body.length > MAX_BYTES) throw new Error('response too large');
    const h = proxiedHeaders(r.headers.get('content-type'));
    const ra = r.headers.get('retry-after');
    if (ra) h['Retry-After'] = ra;
    res.writeHead(r.status, h).end(body);
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'text/plain' }).end(`upstream: ${e instanceof Error ? e.message : String(e)}`);
  }
  return true;
}

const WELTRADE_WS = 'wss://ws.weltradecharts.com:9443';
const relay = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

/** Upstream for /xws/weltrade[/…]: always Weltrade's own host (null = refuse, undefined = not this route). */
export function weltradeUpstream(url: string): string | null | undefined {
  const u = new URL(url, 'http://x');
  if (u.pathname !== '/xws/weltrade' && !u.pathname.startsWith('/xws/weltrade/')) return undefined;
  const target = new URL(`${u.pathname.slice('/xws/weltrade'.length) || '/'}${u.search}`, WELTRADE_WS);
  return target.host === new URL(WELTRADE_WS).host && !target.username ? target.toString() : null;
}

/** /xws/weltrade/… → Weltrade's socket with its Origin. Returns false for other paths. */
export function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
  const target = weltradeUpstream(req.url ?? '/');
  if (target === undefined) return false;
  if (target === null) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return true;
  }
  relay.handleUpgrade(req, socket, head, (client) => {
    const up = new WebSocket(target, { headers: { Origin: 'https://weltradecharts.com' }, handshakeTimeout: 15_000 });
    const queue: string[] = []; // text, like the frames sent once the upstream is open
    up.on('open', () => {
      for (const m of queue.splice(0)) up.send(m);
    });
    up.on('message', (d) => client.readyState === WebSocket.OPEN && client.send(d.toString()));
    client.on('message', (d) => (up.readyState === WebSocket.OPEN ? up.send(d.toString()) : queue.length < 100 && queue.push(d.toString())));
    const end = () => {
      try {
        up.close();
      } catch {
        /* closed */
      }
      try {
        client.close();
      } catch {
        /* closed */
      }
    };
    up.on('close', end);
    up.on('error', end);
    client.on('close', end);
    client.on('error', end);
  });
  return true;
}
