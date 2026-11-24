/// <reference types="vitest/config" />
import { defineConfig } from 'vite';

// Same-origin proxies for providers that send no CORS headers (the desktop app fetches these in the main process).
const proxy = {
  // The ForexFactory calendar feed.
  '/ffcal': { target: 'https://nfs.faireconomy.media', changeOrigin: true, rewrite: (p: string) => p.replace(/^\/ffcal/, '') },
  // Public exchange REST without CORS (src/feeds/publicRest.ts): /xrest/<alias>/path → https://<host>/path.
  ...Object.fromEntries(
    Object.entries({ bitfinex: 'api-pub.bitfinex.com', bitmex: 'www.bitmex.com', phemex: 'api.phemex.com', whitebit: 'whitebit.com', krakenfut: 'futures.kraken.com', weltrade: 'weltradecharts.com' }).map(([alias, host]) => [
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

export default defineConfig({
  // Relative asset paths so the same build runs from a web server or from file:// inside the desktop shell.
  base: './',
  // No source maps in the build: they would ship the full readable source inside the installer.
  // Pages: the app, the detached Trading Journal window and the built-in web browser's toolbar.
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: { input: { main: 'index.html', journal: 'journal.html', browser: 'browser.html' } },
  },
  server: { port: 5173, proxy },
  preview: { proxy },
  // The end-to-end simulations take a few seconds each; under a full parallel run they need more than 5 s.
  // Custom JS indicators / plugins run in the real sandbox worker, as a node worker thread (tests/setup/sandboxNode.ts).
  test: { testTimeout: 30_000, setupFiles: ['tests/setup/sandboxNode.ts'] },
});
