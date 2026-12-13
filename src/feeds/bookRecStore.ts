import type { BookRecStore } from '../core/bookRecorder';

/**
 * IndexedDB store for the order-book recorder (heatmap history). One object store, records keyed by
 * [key, t0] where key = "<feed kind>|<symbol>". Works in the desktop app and the web version (browser storage on
 * this computer; nothing is uploaded).
 */

const DB = 'trademax-bookrec';
const STORE = 'chunks';
const ENABLED_KEY = 'trademax.bookrec.v1';

interface Row {
  key: string;
  t0: number;
  t1: number;
  data: ArrayBuffer;
}

let dbP: Promise<IDBDatabase> | undefined;
function db(): Promise<IDBDatabase> {
  dbP ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(STORE)) {
        const s = d.createObjectStore(STORE, { keyPath: ['key', 't0'] });
        s.createIndex('t1', 't1');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbP.catch(() => (dbP = undefined));
  return dbP;
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

export const idbBookStore: BookRecStore = {
  async put(key, t0, t1, data) {
    const d = await db();
    const tx = d.transaction(STORE, 'readwrite');
    const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    tx.objectStore(STORE).put({ key, t0, t1, data: buf } satisfies Row);
    await done(tx);
  },
  async load(key, since) {
    const d = await db();
    const tx = d.transaction(STORE, 'readonly');
    // t0 ≥ since − 1 h covers every chunk that ends after `since`.
    const req = tx.objectStore(STORE).getAll(IDBKeyRange.bound([key, since - 3600_000], [key, Infinity]));
    const rows = await new Promise<Row[]>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result as Row[]);
      req.onerror = () => reject(req.error);
    });
    return rows.filter((r) => r.t1 >= since).sort((a, b) => a.t0 - b.t0).map((r) => new Float64Array(r.data));
  },
  async prune(before) {
    const d = await db();
    const tx = d.transaction(STORE, 'readwrite');
    const req = tx.objectStore(STORE).index('t1').openCursor(IDBKeyRange.upperBound(before));
    req.onsuccess = () => {
      const c = req.result;
      if (c) {
        c.delete();
        c.continue();
      }
    };
    await done(tx);
  },
  async clear() {
    const d = await db();
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    await done(tx);
  },
};

/** Recording on/off (default on). */
export function bookRecEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setBookRecEnabled(on: boolean): void {
  try {
    localStorage.setItem(ENABLED_KEY, on ? 'on' : 'off');
  } catch {
    /* storage blocked */
  }
}

/** Bytes and chunks stored (all symbols), and the oldest chunk start. */
export async function bookRecBytes(): Promise<{ bytes: number; chunks: number; oldest: number }> {
  const d = await db();
  const tx = d.transaction(STORE, 'readonly');
  const req = tx.objectStore(STORE).openCursor();
  let bytes = 0;
  let chunks = 0;
  let oldest = Infinity;
  await new Promise<void>((resolve, reject) => {
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return resolve();
      const r = c.value as Row;
      bytes += r.data.byteLength;
      chunks++;
      oldest = Math.min(oldest, r.t0);
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return { bytes, chunks, oldest };
}
