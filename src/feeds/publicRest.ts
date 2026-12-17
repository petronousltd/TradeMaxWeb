/**
 * GET access to public market-data REST APIs that send no CORS headers (verified 2026-10-30 from a
 * http://localhost:5173 page: Bitfinex api-pub, BitMEX, Phemex and WhiteBIT REST all fail with "Failed to fetch").
 * Routing, in order:
 *  1. desktop app: the Electron main process fetches it (electron/publicRest.cjs, host allow-list, Secure DNS);
 *  2. dev server: the same-origin Vite proxy `/xrest/<alias>/…` (vite.config.ts);
 *  3. direct fetch (Node scripts/tests; a plain static web build, where the browser blocks it).
 * Only the allow-listed hosts below are routed; anything else is a plain fetch. GET only, no credentials.
 */

/** Host → proxy alias. Keep in sync with vite.config.ts and electron/publicRest.cjs. */
export const PUBLIC_REST_HOSTS: Record<string, string> = {
  'api-pub.bitfinex.com': 'bitfinex',
  'www.bitmex.com': 'bitmex',
  'api.phemex.com': 'phemex',
  'whitebit.com': 'whitebit',
  // Kraken Futures charts / history REST answer with an empty Access-Control-Allow-Origin (verified 2026-11-10).
  'futures.kraken.com': 'krakenfut',
  // Weltrade chart history (weltradecharts.com/v1/charts/history) sends no CORS header (verified 2026-11-24).
  'weltradecharts.com': 'weltrade',
  // Vest Markets REST sends no CORS header (verified 2026-11-29). Routed only in the web build (src/feeds/vest.ts).
  'api-gateway.hz.vestmarkets.com': 'vest',
  // CFTC Commitments of Traders history files (cftc.gov/files/dea/history/*.zip) send no CORS header (verified 2026-12-11).
  'www.cftc.gov': 'cftc',
  // Fed funds futures quotes for the Stats rate path (v8/finance/spark), no CORS header (verified 2026-12-12).
  'query1.finance.yahoo.com': 'yahoo',
  // Clanker token list (Coin scanner source, www.clanker.world/api/tokens) sends no CORS header (verified 2026-12-14).
  'www.clanker.world': 'clanker',
  // HTX spot tickers (api.huobi.pro/market/tickers, Perps independent prices) send no CORS header (verified 2026-12-17).
  'api.huobi.pro': 'htx',
};

import { IS_WEB } from '../web/flags';

interface DesktopRest {
  publicGet?: (url: string) => Promise<{ status: number; body: string; retryAfter?: string | null; b64?: boolean }>;
}

function abortable<T>(p: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const on = () => reject(new Error('aborted'));
    signal.addEventListener('abort', on, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', on);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', on);
        reject(e);
      },
    );
  });
}

/** Drop-in `fetch` for the allow-listed public REST hosts (see module comment). */
export async function publicFetch(url: string, init?: RequestInit): Promise<Response> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return fetch(url, init);
  }
  const alias = PUBLIC_REST_HOSTS[u.host];
  if (!alias || typeof window === 'undefined' || (init?.method && init.method !== 'GET')) return fetch(url, init);
  const desktop = (window as unknown as { trademaxDesktop?: DesktopRest }).trademaxDesktop;
  // The web build's server answers /xrest/<alias> for every host above (server/proxy.ts).
  if (desktop?.publicGet && !IS_WEB) {
    const r = await abortable(desktop.publicGet(url), init?.signal);
    const headers: Record<string, string> = { 'content-type': r.b64 ? 'application/octet-stream' : 'application/json' };
    if (r.retryAfter) headers['retry-after'] = r.retryAfter;
    // Binary bodies (zip files) come base64-encoded over IPC.
    const body = r.b64 ? Uint8Array.from(atob(r.body), (ch) => ch.charCodeAt(0)) : r.body;
    return new Response(body, { status: r.status, headers });
  }
  try {
    const r = await fetch(`/xrest/${alias}${u.pathname}${u.search}`, init);
    // A static build answers unknown paths with index.html (or 404): fall through to the direct request.
    if (r.status !== 404 && !/html/i.test(r.headers.get('content-type') ?? 'text/html')) return r;
  } catch (e) {
    if (init?.signal?.aborted) throw e;
  }
  return fetch(url, init);
}
