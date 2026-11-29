// Web build entry for index.html (vite.config.ts swaps it in for src/main.ts in `--mode web`).
import { bootWeb } from './bootstrap';

await bootWeb();
await import('../main');
