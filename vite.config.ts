/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import type { OutputChunk } from 'rollup';
import { fileURLToPath } from 'node:url';
import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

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

/**
 * Web build: the page's entry first signs in and pulls the saved state (src/web/bootstrap.ts), and only then imports the
 * app (src/main.ts, several MB). Preloading that chunk and its imports from the HTML downloads and compiles it during
 * the sign-in round trips instead of after them; it still runs only when the entry imports it.
 */
function preloadApp(): Plugin {
  return {
    name: 'trademax-preload-app',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const bundle = ctx.bundle;
        const entry = ctx.chunk;
        if (!bundle || !entry) return html;
        const chunks = new Map<string, OutputChunk>();
        for (const c of Object.values(bundle)) if (c.type === 'chunk') chunks.set(c.fileName, c);
        // The page entry (src/web/entry*.ts) dynamically imports only the app.
        const app = entry.dynamicImports.map((n) => chunks.get(n)).filter((c): c is OutputChunk => !!c);
        const js = new Set<string>();
        const css = new Set<string>();
        const walk = (c: OutputChunk) => {
          if (js.has(c.fileName)) return;
          js.add(c.fileName);
          for (const f of c.viteMetadata?.importedCss ?? []) css.add(f);
          for (const n of c.imports) {
            const d = chunks.get(n);
            if (d) walk(d);
          }
        };
        app.forEach(walk);
        const tags = [
          ...[...js].filter((f) => !html.includes(f)).map((f) => `<link rel="modulepreload" crossorigin href="./${f}">`),
          // Fetched only: applying the app's styles before it runs would restyle the sign-in screens.
          ...[...css].filter((f) => !html.includes(f)).map((f) => `<link rel="preload" as="style" crossorigin href="./${f}">`),
        ];
        return tags.length ? html.replace('</head>', `    ${tags.join('\n    ')}\n  </head>`) : html;
      },
    },
  };
}

/** Text files the web server sends pre-compressed (server/http.ts → serveStatic). */
const BROTLI_EXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt', '.wasm']);

/**
 * Web build: a Brotli copy (quality 11) of every text file over 1 KB, as <file>.br. The server sends it to browsers that
 * accept br: about a quarter smaller than the proxy's on-the-fly gzip/zstd, with no compression work per request.
 */
function brotliAssets(): Plugin {
  let outDir = '';
  const compress = promisify(zlib.brotliCompress);
  return {
    name: 'trademax-brotli',
    apply: 'build',
    configResolved(c) {
      outDir = nodePath.resolve(c.root, c.build.outDir);
    },
    async closeBundle() {
      const files: string[] = [];
      const walk = (d: string) => {
        for (const e of nodeFs.readdirSync(d, { withFileTypes: true })) {
          const p = nodePath.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (BROTLI_EXT.has(nodePath.extname(e.name).toLowerCase()) && nodeFs.statSync(p).size >= 1024) files.push(p);
        }
      };
      if (!nodeFs.existsSync(outDir)) return;
      walk(outDir);
      // Largest first, a few at a time (zlib runs them on the thread pool).
      files.sort((a, b) => nodeFs.statSync(b).size - nodeFs.statSync(a).size);
      let next = 0;
      const work = async () => {
        while (next < files.length) {
          const p = files[next++];
          const raw = nodeFs.readFileSync(p);
          const out = await compress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
          if (out.length < raw.length) nodeFs.writeFileSync(`${p}.br`, out);
        }
      };
      await Promise.all(Array.from({ length: 4 }, work));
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
  plugins: mode === 'web' ? [tmWebPlugin(), preloadApp(), brotliAssets(), cftcDevProxy()] : [cftcDevProxy()],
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
