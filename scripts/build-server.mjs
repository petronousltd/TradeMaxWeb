// Bundles the TradeMax web server (server/main.ts) into dist-server/main.mjs. npm packages stay external (installed in
// the image); the desktop main-process modules are loaded at run time from electron/ (server/modules.ts).
import { build } from 'esbuild';

await build({
  entryPoints: ['server/main.ts'],
  outfile: 'dist-server/main.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: false,
  legalComments: 'none',
  banner: { js: "import { createRequire as __tmCreateRequire } from 'node:module'; const require = __tmCreateRequire(import.meta.url);" },
  logLevel: 'info',
});
