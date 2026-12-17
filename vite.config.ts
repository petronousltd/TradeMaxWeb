/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { fileURLToPath } from 'node:url';

/**
 * Dev: /xrest/cftc/… → 'www.cftc.gov' with fetch. cftc.gov refuses Node's https client (http-proxy gets 403, verified
 * 2026-12-11) but accepts fetch, which is also what server/proxy.ts uses in the web build.
 */
function cftcDevProxy(): Plugin {
  return {
    name: 'trademax-cftc-proxy',
    configureServer(server) {
      server.middlewares.use('/xrest/cftc', (req, res) => {
        const path = (req.url ?? '/').split('?')[0];
        if (req.method !== 'GET' || !/^\/(files\/dea|dea)\//.test(path)) {
          res.statusCode = 404;
          res.end();
          return;
        }
        fetch(`https://www.cftc.gov${path}`, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
          .then(async (r) => {
            res.statusCode = r.status;
            res.setHeader('Content-Type', r.headers.get('content-type') ?? 'application/octet-stream');
            res.setHeader('Cache-Control', 'no-store');
            res.end(Buffer.from(await r.arrayBuffer()));
          })
          .catch((e: unknown) => {
            res.statusCode = 502;
            res.setHeader('Content-Type', 'text/plain');
            res.end(`upstream: ${e instanceof Error ? e.message : String(e)}`);
          });
      });
    },
  };
}

/**
 * `--mode web` (npm run build:web): the self-hosted web build served by server/. The pages start with src/web/entry*.ts,
 * and electron/preload.cjs — the desktop app's own preload, unchanged — is loaded as an ES module whose
 * `require('electron')` is src/web/electronShim.ts (window APIs over the server's WebSocket).
 */
function tmWebPlugin(): Plugin {
  const slash = (p: string) => p.split('\\').join('/');
  const preload = slash(fileURLToPath(new URL('./electron/preload.cjs', import.meta.url)));
  const shim = slash(fileURLToPath(new URL('./src/web/electronShim.ts', import.meta.url)));
  return {
    name: 'trademax-web',
    resolveId(id) {
      if (id === 'virtual:tm-preload') return preload;
      return undefined;
    },
    transform(code, id) {
      if (slash(id) !== preload) return undefined;
      const req = "const { contextBridge, ipcRenderer } = require('electron');";
      if (!code.includes(req)) throw new Error('electron/preload.cjs: the require line changed — update vite.config.ts');
      return { code: code.replace(req, `import { contextBridge, ipcRenderer } from ${JSON.stringify(shim)};`), map: null };
    },
    // 'pre': before Vite collects the page's entry script.
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => html.replace('src="./src/main.ts"', 'src="./src/web/entry.ts"').replace('src="./src/journalWindow.ts"', 'src="./src/web/entryJournal.ts"'),
    },
  };
}

// Same-origin proxies for providers that send no CORS headers (the desktop app fetches these in the main process).
const proxy = {
  // The ForexFactory calendar feed.
  '/ffcal': { target: 'https://nfs.faireconomy.media', changeOrigin: true, rewrite: (p: string) => p.replace(/^\/ffcal/, '') },
  // The Nasdaq economic calendar (actual values; answers browser-like requests only).
  '/nasdaqcal': {
    target: 'https://api.nasdaq.com',
    changeOrigin: true,
    rewrite: (p: string) => p.replace(/^\/nasdaqcal/, ''),
    headers: { Origin: 'https://www.nasdaq.com', Referer: 'https://www.nasdaq.com/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36' },
  },
  // The GS Quant risk sidecar (bridges/python/gsquant_server.py) when it runs on this machine: /gsquant/risk → 127.0.0.1:6910.
  '/gsquant': { target: 'http://127.0.0.1:6910', changeOrigin: true, rewrite: (p: string) => p.replace(/^\/gsquant/, '') },
  // The OpenBB sidecar (electron/openbb.cjs) when it runs on this machine: /openbb/api/v1/… → 127.0.0.1:6900.
  '/openbb': { target: 'http://127.0.0.1:6900', changeOrigin: true, rewrite: (p: string) => p.replace(/^\/openbb/, '') },
  // Public exchange REST without CORS (src/feeds/publicRest.ts): /xrest/<alias>/path → https://<host>/path.
  ...Object.fromEntries(
    Object.entries({ bitfinex: 'api-pub.bitfinex.com', bitmex: 'www.bitmex.com', phemex: 'api.phemex.com', whitebit: 'whitebit.com', krakenfut: 'futures.kraken.com', weltrade: 'weltradecharts.com', vest: 'api-gateway.hz.vestmarkets.com', yahoo: 'query1.finance.yahoo.com', clanker: 'www.clanker.world', htx: 'api.huobi.pro' }).map(([alias, host]) => [
      `/xrest/${alias}/`,
      { target: `https://${host}`, changeOrigin: true, rewrite: (p: string) => p.replace(`/xrest/${alias}`, '') },
    ]),
  ),
  // Weltrade live ticks: the socket server only accepts its own Origin (src/feeds/weltrade.ts).
  '/xws/weltrade': {
    target: 'wss://ws.weltradecharts.com:9443',
    ws: true,
    changeOrigin: true,
    headers: { Origin: 'https://weltradecharts.com' },
    rewrite: (p: string) => p.replace(/^\/xws\/weltrade/, ''),
  },
};

export default defineConfig(({ mode }) => ({
  plugins: mode === 'web' ? [tmWebPlugin(), cftcDevProxy()] : [cftcDevProxy()],
  // Relative asset paths so the same build runs from a web server or from file:// inside the desktop shell.
  base: './',
  // No source maps in the build: they would ship the full readable source inside the installer.
  // Pages: the app, the detached Trading Journal window and the built-in web browser's toolbar.
  build: {
    target: 'es2022',
    sourcemap: false,
    // The web build has no built-in browser page (that is a desktop window) and goes to its own folder.
    outDir: mode === 'web' ? 'dist-web' : 'dist',
    rollupOptions: { input: mode === 'web' ? { main: 'index.html', journal: 'journal.html' } : { main: 'index.html', journal: 'journal.html', browser: 'browser.html' } },
  },
  server: { port: 5173, proxy },
  preview: { proxy },
  // The end-to-end simulations take a few seconds each; under a full parallel run they need more than 5 s.
  // Custom JS indicators / plugins run in the real sandbox worker, as a node worker thread (tests/setup/sandboxNode.ts).
  test: { testTimeout: 30_000, setupFiles: ['tests/setup/sandboxNode.ts'] },
}));
