/**
 * HTTP side of the TradeMax server: sign-in page, the static web build (dist-web), and small JSON APIs.
 * Kept free of process-level state so tests can drive it with fake requests.
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on same-site POSTs (sameOrigin below).
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

/** A file under `root` for a URL path, refusing anything that escapes it (exported for tests). */
export function staticFile(root: string, urlPath: string): string | undefined {
  let p: string;
  try {
    p = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return undefined;
  }
  if (p.includes('\0')) return undefined;
  if (p === '/' || p === '') p = '/index.html';
  const abs = path.resolve(root, `.${path.posix.normalize(p)}`);
  const rootAbs = path.resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return undefined;
  return abs;
}

/** Text types the build pre-compresses (vite.config.ts → brotliAssets). */
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt', '.wasm']);

/** "br" listed in Accept-Encoding with a non-zero q. */
export const acceptsBrotli = (req: IncomingMessage): boolean => {
  const ae = req.headers['accept-encoding'];
  return (Array.isArray(ae) ? ae.join(',') : ae ?? '').split(',').some((tok) => {
    const [name, ...params] = tok.split(';').map((x) => x.trim().toLowerCase());
    if (name !== 'br') return false;
    const q = params.find((x) => x.startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
};

/** The pre-compressed copy of `file`, if the build wrote one at least as new as the file. */
function brotliCopy(file: string, st: fs.Stats): fs.Stats | undefined {
  try {
    const b = fs.statSync(`${file}.br`);
    return b.isFile() && b.mtimeMs >= st.mtimeMs ? b : undefined;
  } catch {
    return undefined;
  }
}

export function serveStatic(root: string, req: IncomingMessage, res: ServerResponse): boolean {
  const file = staticFile(root, req.url ?? '/');
  if (!file) return false;
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  const ext = path.extname(file).toLowerCase();
  const immutable = /[\\/]assets[\\/]/.test(file);
  // The build writes a Brotli copy (<file>.br, quality 11) next to each text asset: send it to browsers that take br.
  // Smaller than an on-the-fly gzip/zstd (the proxy leaves an already-encoded response as it is) and costs no CPU per request.
  const br = COMPRESSIBLE.has(ext) && acceptsBrotli(req) ? brotliCopy(file, st) : undefined;
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': TYPES[ext] ?? 'application/octet-stream',
    'Content-Length': String(br ? br.size : st.size),
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...(COMPRESSIBLE.has(ext) ? { Vary: 'Accept-Encoding' } : {}),
    ...(br ? { 'Content-Encoding': 'br' } : {}),
    ...(ext === '.html' ? { 'Content-Security-Policy': "frame-ancestors 'none'" } : {}),
  });
  if (req.method === 'HEAD') res.end();
  else fs.createReadStream(br ? `${file}.br` : file).pipe(res);
  return true;
}

export function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const s = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra }).end(s);
}

export async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Same-origin check for state-changing requests and sockets (the session cookie is also SameSite=Strict). */
export function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return req.method === 'GET' || req.method === 'HEAD';
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** Where to go after sign-in: a path on this site only. */
export function safeNext(next: unknown): string {
  const s = String(next ?? '');
  return /^\/(?!\/)[A-Za-z0-9\-._~%!$&'()*+,;=:@/?]*$/.test(s) && !s.startsWith('/login') ? s : '/';
}

/**
 * The desktop app's own sign-in page (electron/login.html), served unchanged except for one script placed before its
 * own: the `window.trademaxDesktop.sso` it calls (status / signIn / enter / signOut / user), answered by this server.
 * The page's CSP allows no requests, so the status is written into that script.
 */
export function desktopLoginPage(html: string, status: unknown, next: string): string {
  const data = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, '');
  const shim = `<script>(() => {
  const S = ${data(status)}, N = ${data(safeNext(next))};
  const away = (u) => { location.href = u; return new Promise(() => {}); };
  window.trademaxDesktop = { sso: {
    status: async () => S,
    user: async () => S.user || null,
    signIn: () => away('/auth/login?next=' + encodeURIComponent(N)),
    enter: async () => { location.replace(N); return true; },
    signOut: () => away('/logout'),
  } };
})();</script>
    `;
  const at = html.indexOf('<script>');
  if (at < 0) throw new Error('electron/login.html has no <script> — update server/http.ts');
  return html.slice(0, at) + shim + html.slice(at);
}
