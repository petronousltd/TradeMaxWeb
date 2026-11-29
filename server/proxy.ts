/**
 * The same-origin proxies the browser build needs for providers that send no CORS headers — the routes vite.config.ts
 * gives `npm run dev`: the ForexFactory calendar, public exchange REST (/xrest/<alias>/…) and Weltrade's tick socket,
 * which only accepts its own Origin. GET only, fixed upstream hosts, no cookies forwarded.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';

export const XREST_HOSTS: Record<string, string> = {
  bitfinex: 'api-pub.bitfinex.com',
  bitmex: 'www.bitmex.com',
  phemex: 'api.phemex.com',
  whitebit: 'whitebit.com',
  krakenfut: 'futures.kraken.com',
  weltrade: 'weltradecharts.com',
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
    const h: Record<string, string> = { 'Content-Type': r.headers.get('content-type') ?? 'application/octet-stream', 'Cache-Control': 'no-store' };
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

/** /xws/weltrade/… → Weltrade's socket with its Origin. Returns false for other paths. */
export function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
  const u = new URL(req.url ?? '/', 'http://x');
  if (!u.pathname.startsWith('/xws/weltrade')) return false;
  relay.handleUpgrade(req, socket, head, (client) => {
    const up = new WebSocket(`${WELTRADE_WS}${u.pathname.slice('/xws/weltrade'.length) || '/'}${u.search}`, { headers: { Origin: 'https://weltradecharts.com' }, handshakeTimeout: 15_000 });
    const queue: Buffer[] = [];
    up.on('open', () => {
      for (const m of queue.splice(0)) up.send(m);
    });
    up.on('message', (d) => client.readyState === WebSocket.OPEN && client.send(d.toString()));
    client.on('message', (d) => (up.readyState === WebSocket.OPEN ? up.send(d.toString()) : queue.length < 100 && queue.push(d)));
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
