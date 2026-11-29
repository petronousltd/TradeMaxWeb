// Web build entry for journal.html (vite.config.ts swaps it in for src/journalWindow.ts in `--mode web`).
import { bootWeb } from './bootstrap';

await bootWeb();
await import('../journalWindow');
