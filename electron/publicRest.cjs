// Public market-data REST for venues whose APIs send no CORS headers (Bitfinex, BitMEX, Phemex, WhiteBIT,
// Kraken Futures charts / history).
// The renderer asks for a URL; only GET requests to the allow-listed hosts are made, with no cookies or
// credentials. electron's net.fetch uses Chromium's resolver, so the app's Secure DNS setting applies.
// Keep the host list in sync with src/feeds/publicRest.ts.
const { net } = require('electron');

const HOSTS = new Set(['api-pub.bitfinex.com', 'www.bitmex.com', 'api.phemex.com', 'whitebit.com', 'futures.kraken.com', 'weltradecharts.com', 'api-gateway.hz.vestmarkets.com', 'www.cftc.gov', 'query1.finance.yahoo.com', 'www.clanker.world', 'api.huobi.pro']);
// Hosts that serve files (zip): the body goes back base64-encoded so the bytes survive IPC.
const BINARY = new Set(['www.cftc.gov']);
const MAX_BYTES = 16 * 1024 * 1024;

function allowed(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' && HOSTS.has(u.host) && !u.username && !u.password;
  } catch {
    return false;
  }
}

function registerPublicRest(ipcMain) {
  ipcMain.handle('public-get', async (_e, url) => {
    if (!allowed(url)) throw new Error('host not allowed');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20_000);
    try {
      // No redirects: an allow-listed host must not be able to bounce the request to another server.
      const r = await net.fetch(String(url), { method: 'GET', redirect: 'error', signal: ctl.signal, credentials: 'omit', cache: 'no-store', headers: { Accept: BINARY.has(new URL(String(url)).host) ? '*/*' : 'application/json' } });
      if (r.status >= 300 && r.status < 400) throw new Error('redirect refused');
      if (BINARY.has(new URL(String(url)).host)) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > MAX_BYTES) throw new Error('response too large');
        return { status: r.status, body: buf.toString('base64'), b64: true, retryAfter: r.headers.get('retry-after') };
      }
      const body = await r.text();
      if (body.length > MAX_BYTES) throw new Error('response too large');
      return { status: r.status, body, retryAfter: r.headers.get('retry-after') };
    } finally {
      clearTimeout(timer);
    }
  });
}

module.exports = { registerPublicRest, allowed };
