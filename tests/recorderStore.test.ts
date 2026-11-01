import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { parseNdjson } from '../src/workflow/recorder';

const require = createRequire(import.meta.url);
const { createRecorderStore } = require('../electron/recorderStore.cjs');
const root = mkdtempSync(join(tmpdir(), 'tmrec-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('continuous recorder store', () => {
  it('writes gzip NDJSON that parses back into trades and books, and lists/deletes safely', async () => {
    const store = createRecorderStore({ root });
    store.open('BTC/USDT', { t: 'H', v: 1, symbol: 'BTC/USDT', rowSizeHint: 5, startedAt: 1 });
    store.append([JSON.stringify({ t: 'T', ts: 1, p: 100, s: 2, d: 1 }), JSON.stringify({ t: 'B', ts: 2, b: [[99, 5]], a: [[101, 4]] })]);
    store.append([JSON.stringify({ t: 'T', ts: 3, p: 99, s: 1, d: -1 })]);
    store.close();
    await new Promise((r) => setTimeout(r, 200)); // let the write stream finish

    const files = store.list();
    expect(files).toHaveLength(1);
    expect(files[0].symbol).toBe('BTC_USDT'); // path-safe directory name
    const rec = parseNdjson(gunzipSync(store.read(files[0].id)).toString('utf8'));
    expect(rec.header?.rowSizeHint).toBe(5);
    expect(rec.trades.map((t) => t.side)).toEqual(['buy', 'sell']);
    expect(rec.books[0].asks).toEqual([[101, 4]]);

    expect(() => store.read('../../etc/passwd')).toThrow(/invalid/);
    store.remove(files[0].id);
    expect(store.list()).toHaveLength(0);
  });
});
