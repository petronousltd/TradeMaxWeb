import { defineConfig } from 'vite';

// Same-origin proxies for providers that send no CORS headers (the desktop app fetches these in the main process).
const proxy = {
  // The ForexFactory calendar feed.
  '/ffcal': { target: 'https://nfs.faireconomy.media', changeOrigin: true, rewrite: (p: string) => p.replace(/^\/ffcal/, '') },
  // Public exchange REST without CORS (src/feeds/publicRest.ts): /xrest/<alias>/path → https://<host>/path.
  ...Object.fromEntries(
    Object.entries({ bitfinex: 'api-pub.bitfinex.com', bitmex: 'www.bitmex.com', phemex: 'api.phemex.com', whitebit: 'whitebit.com' }).map(([alias, host]) => [
      `/xrest/${alias}/`,
      { target: `https://${host}`, changeOrigin: true, rewrite: (p: string) => p.replace(`/xrest/${alias}`, '') },
    ]),
  ),
};

export default defineConfig({
  // Relative asset paths so the same build runs from a web server or from file:// inside the desktop shell.
  base: './',
  build: { target: 'es2022', outDir: 'dist', sourcemap: true },
  server: { port: 5173, proxy },
  preview: { proxy },
});
